import inquirer from 'inquirer'
import { Auth } from './auth.js'
import { fetcher } from './fetcher.js'

/* -------------------------------------------------------------------------- */
/*                                   Types                                    */
/* -------------------------------------------------------------------------- */

type MediaKind = 'ANIME' | 'MANGA'
type ListStatus =
  'CURRENT' | 'PLANNING' | 'COMPLETED' | 'DROPPED' | 'PAUSED' | 'REPEATING'
type UserId = NonNullable<Awaited<ReturnType<typeof Auth.MyUserId>>>

interface MoveOptions {
  dryRun?: boolean
}

interface GqlError {
  message: string
}

interface RawEntry {
  id?: number
  status?: ListStatus | null
  hiddenFromStatusLists?: boolean | null
  customLists?: unknown
  media?: {
    id?: number
    title?: {
      userPreferred?: string | null
      english?: string | null
      romaji?: string | null
    } | null
  } | null
}

interface RawGroup {
  name: string
  isCustomList?: boolean | null
  status?: ListStatus | null
  entries?: (RawEntry | null)[] | null
}

interface CollectionResponse {
  data?: {
    MediaListCollection?: {
      hasNextChunk?: boolean | null
      lists?: (RawGroup | null)[] | null
    } | null
  }
  errors?: GqlError[]
}

interface ViewerOptionsResponse {
  data?: {
    Viewer?: {
      mediaListOptions?: {
        animeList?: { customLists?: (string | null)[] | null } | null
        mangaList?: { customLists?: (string | null)[] | null } | null
      } | null
    } | null
  }
  errors?: GqlError[]
}

interface SaveResponse {
  data?: { SaveMediaListEntry?: { id?: number } | null }
  errors?: GqlError[]
}

type ListRef =
  | { kind: 'status'; status: ListStatus; label: string }
  | { kind: 'custom'; name: string; label: string }

interface Entry {
  id: number
  title: string
  status: ListStatus | undefined
  hidden: boolean
  customLists: string[]
}

interface Group {
  ref: ListRef
  entries: Map<number, Entry>
}

interface SaveVariables {
  id: number
  status?: ListStatus
  hidden?: boolean
  customLists?: string[]
}

interface PlannedUpdate {
  title: string
  variables: SaveVariables
}

/* -------------------------------------------------------------------------- */
/*                                 Constants                                  */
/* -------------------------------------------------------------------------- */

const PER_CHUNK = 500
const MAX_CHUNKS = 100
const MUTATION_INTERVAL_MS = 750
const MAX_CONSECUTIVE_FAILURES = 5
const PREVIEW_LIMIT = 10
const FAILURE_PREVIEW_LIMIT = 20

const STATUS_ORDER: ListStatus[] = [
  'CURRENT',
  'PLANNING',
  'COMPLETED',
  'PAUSED',
  'DROPPED',
  'REPEATING',
]

const STATUS_LABELS: Record<MediaKind, Record<ListStatus, string>> = {
  ANIME: {
    CURRENT: 'Watching',
    PLANNING: 'Planning',
    COMPLETED: 'Completed',
    PAUSED: 'Paused',
    DROPPED: 'Dropped',
    REPEATING: 'Rewatching',
  },
  MANGA: {
    CURRENT: 'Reading',
    PLANNING: 'Planning',
    COMPLETED: 'Completed',
    PAUSED: 'Paused',
    DROPPED: 'Dropped',
    REPEATING: 'Rereading',
  },
}

const listCollectionQuery = `query ($userId: Int, $type: MediaType, $chunk: Int, $perChunk: Int) {
  MediaListCollection(userId: $userId, type: $type, chunk: $chunk, perChunk: $perChunk, forceSingleCompletedList: true) {
    hasNextChunk
    lists {
      name
      isCustomList
      status
      entries {
        id
        status
        hiddenFromStatusLists
        customLists(asArray: true)
        media { id title { userPreferred english romaji } }
      }
    }
  }
}`

const viewerListOptionsQuery = `{
  Viewer { mediaListOptions { animeList { customLists } mangaList { customLists } } }
}`

const saveEntryMutation = `mutation ($id: Int, $status: MediaListStatus, $hidden: Boolean, $customLists: [String]) {
  SaveMediaListEntry(id: $id, status: $status, hiddenFromStatusLists: $hidden, customLists: $customLists) {
    id
  }
}`

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const refKey = (ref: ListRef): string =>
  ref.kind === 'custom' ? `custom:${ref.name}` : `status:${ref.status}`

const describeRef = (ref: ListRef): string =>
  `${ref.label} (${ref.kind === 'custom' ? 'custom list' : 'status list'})`

function compareRefs(a: ListRef, b: ListRef): number {
  if (a.kind !== b.kind) return a.kind === 'status' ? -1 : 1
  if (a.kind === 'status' && b.kind === 'status') {
    return STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status)
  }
  return a.label.localeCompare(b.label)
}

/** `customLists(asArray: true)` returns names; also tolerate the `{name: bool}` map shape. */
function toNameArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string')
  }
  if (value && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name)
  }
  return []
}

function pickTitle(raw: RawEntry): string {
  const t = raw.media?.title
  return (
    t?.userPreferred ||
    t?.english ||
    t?.romaji ||
    (raw.media?.id !== undefined
      ? `Media #${raw.media.id}`
      : `Entry #${raw.id}`)
  )
}

function isDryRun(options: unknown): boolean {
  return (
    typeof options === 'object' &&
    options !== null &&
    (options as MoveOptions).dryRun === true
  )
}

/** Fetches every chunk of the user's list collection, merged by list. Returns null on any failure. */
async function loadGroups(
  userId: UserId,
  kind: MediaKind
): Promise<Map<string, Group> | null> {
  const groups = new Map<string, Group>()

  for (let chunk = 1; chunk <= MAX_CHUNKS; chunk++) {
    const res = await fetcher<CollectionResponse>(listCollectionQuery, {
      userId,
      type: kind,
      chunk,
      perChunk: PER_CHUNK,
    })

    if (!res) return null
    if (res.errors?.length) {
      console.error(`\n${res.errors[0]?.message ?? 'Unknown API error'}`)
      return null
    }

    const collection = res.data?.MediaListCollection
    if (!collection) return groups

    for (const raw of collection.lists ?? []) {
      if (!raw) continue

      let ref: ListRef | null = null
      if (raw.isCustomList) {
        ref = { kind: 'custom', name: raw.name, label: raw.name }
      } else if (raw.status) {
        ref = {
          kind: 'status',
          status: raw.status,
          label: STATUS_LABELS[kind][raw.status],
        }
      }
      if (!ref) continue

      const key = refKey(ref)
      let group = groups.get(key)
      if (!group) {
        group = { ref, entries: new Map() }
        groups.set(key, group)
      }

      for (const e of raw.entries ?? []) {
        if (!e || typeof e.id !== 'number') continue
        group.entries.set(e.id, {
          id: e.id,
          title: pickTitle(e),
          status: e.status ?? undefined,
          hidden: e.hiddenFromStatusLists === true,
          customLists: toNameArray(e.customLists),
        })
      }
    }

    if (!collection.hasNextChunk) return groups
  }

  console.error(
    `\nStopped after ${MAX_CHUNKS} chunks without reaching the end of your list.`
  )
  return null
}

/** Custom list names from the user's settings (includes empty lists). Best-effort. */
async function loadCustomListNames(kind: MediaKind): Promise<string[]> {
  const res = await fetcher<ViewerOptionsResponse>(viewerListOptionsQuery, {})
  const options = res?.data?.Viewer?.mediaListOptions
  const names =
    (kind === 'ANIME' ? options?.animeList : options?.mangaList)?.customLists ??
    []
  return names.filter((n): n is string => typeof n === 'string' && n.length > 0)
}

/** Computes the minimal set of changes per entry; entries already in the target state are skipped. */
function buildPlan(
  entries: Entry[],
  source: ListRef,
  target: ListRef
): { updates: PlannedUpdate[]; unchanged: number } {
  const updates: PlannedUpdate[] = []
  let unchanged = 0

  for (const entry of entries) {
    const nextLists = new Set(entry.customLists)
    if (source.kind === 'custom') nextLists.delete(source.name)
    if (target.kind === 'custom') nextLists.add(target.name)

    const variables: SaveVariables = { id: entry.id }

    const desiredHidden = target.kind === 'custom'
    if (entry.hidden !== desiredHidden) variables.hidden = desiredHidden

    if (target.kind === 'status' && entry.status !== target.status) {
      variables.status = target.status
    }

    const listsChanged =
      nextLists.size !== entry.customLists.length ||
      entry.customLists.some((name) => !nextLists.has(name))
    if (listsChanged) variables.customLists = [...nextLists]

    if (Object.keys(variables).length === 1) {
      unchanged++
    } else {
      updates.push({ title: entry.title, variables })
    }
  }

  return { updates, unchanged }
}

function printSummary(
  noun: string,
  source: ListRef,
  target: ListRef,
  updates: PlannedUpdate[],
  unchanged: number
): void {
  const statusChanges = updates.filter((u) => u.variables.status).length
  const hiddenOn = updates.filter((u) => u.variables.hidden === true).length
  const hiddenOff = updates.filter((u) => u.variables.hidden === false).length
  const listChanges = updates.filter((u) => u.variables.customLists).length

  console.log(
    `\nMove ${updates.length} ${noun} entr${updates.length === 1 ? 'y' : 'ies'}`
  )
  console.log(`  From: ${describeRef(source)}`)
  console.log(`  To:   ${describeRef(target)}`)
  console.log('\nChanges:')
  if (statusChanges)
    console.log(`  - set status to "${target.label}" on ${statusChanges}`)
  if (listChanges)
    console.log(`  - update custom list membership on ${listChanges}`)
  if (hiddenOn) console.log(`  - hide from status lists on ${hiddenOn}`)
  if (hiddenOff) console.log(`  - show in status lists again on ${hiddenOff}`)
  if (unchanged)
    console.log(`  - ${unchanged} already in the target state (skipped)`)

  console.log('\nPreview:')
  for (const u of updates.slice(0, PREVIEW_LIMIT)) console.log(`  • ${u.title}`)
  if (updates.length > PREVIEW_LIMIT) {
    console.log(`  … and ${updates.length - PREVIEW_LIMIT} more`)
  }
  console.log()
}

async function applyPlan(updates: PlannedUpdate[]): Promise<{
  done: number
  failures: { title: string; reason: string }[]
  aborted: boolean
}> {
  const failures: { title: string; reason: string }[] = []
  let done = 0
  let consecutive = 0
  let aborted = false

  for (let i = 0; i < updates.length; i++) {
    const update = updates[i]
    if (!update) continue

    const res = await fetcher<SaveResponse>(saveEntryMutation, update.variables)
    const saved = res?.data?.SaveMediaListEntry

    if (res && !res.errors?.length && typeof saved?.id === 'number') {
      done++
      consecutive = 0
    } else {
      failures.push({
        title: update.title,
        reason: res?.errors?.[0]?.message ?? 'No response from AniList',
      })
      consecutive++
    }

    process.stdout.write(`\r  Progress: ${i + 1}/${updates.length}`)

    if (consecutive >= MAX_CONSECUTIVE_FAILURES) {
      aborted = true
      break
    }
    if (i < updates.length - 1) await sleep(MUTATION_INTERVAL_MS)
  }

  process.stdout.write('\n')
  return { done, failures, aborted }
}

/* -------------------------------------------------------------------------- */
/*                                   Move                                     */
/* -------------------------------------------------------------------------- */

export class Move {
  public static async Anime(options?: MoveOptions): Promise<void> {
    return Move.run('ANIME', options)
  }

  public static async Manga(options?: MoveOptions): Promise<void> {
    return Move.run('MANGA', options)
  }

  private static async run(kind: MediaKind, options: unknown): Promise<void> {
    const noun = kind === 'ANIME' ? 'anime' : 'manga'
    const dryRunFlag = isDryRun(options)

    try {
      if (!(await Auth.isLoggedIn())) {
        console.log('\nLog-in to use this feature.\n')
        return
      }

      const userId = await Auth.MyUserId()
      if (!userId) {
        console.error(
          '\nCould not determine your user ID. Try logging in again.\n'
        )
        return
      }

      console.log(`\nFetching your ${noun} lists...`)
      const groups = await loadGroups(userId, kind)
      if (!groups) {
        console.error(
          `\nCould not load your ${noun} lists. Nothing was changed.\n`
        )
        return
      }

      const sources = [...groups.values()]
        .filter((g) => g.entries.size > 0)
        .sort((a, b) => compareRefs(a.ref, b.ref))
      if (sources.length === 0) {
        console.log(`\nNo ${noun} found in your lists.\n`)
        return
      }

      // 1. choose the source list
      const { sourceKey } = await inquirer.prompt<{ sourceKey: string }>([
        {
          type: 'list',
          name: 'sourceKey',
          message: 'Move entries FROM which list?',
          choices: sources.map((g) => ({
            name: `${g.ref.label} [${g.ref.kind}] (${g.entries.size})`,
            value: refKey(g.ref),
          })),
        },
      ])
      const sourceGroup = groups.get(sourceKey)
      if (!sourceGroup) return
      const source = sourceGroup.ref

      // 2. choose the destination list
      const customNames = new Set<string>(await loadCustomListNames(kind))
      for (const g of groups.values()) {
        if (g.ref.kind === 'custom') customNames.add(g.ref.name)
      }

      const targets: ListRef[] = [
        ...STATUS_ORDER.map((status): ListRef => ({
          kind: 'status',
          status,
          label: STATUS_LABELS[kind][status],
        })),
        ...[...customNames]
          .sort((a, b) => a.localeCompare(b))
          .map((name): ListRef => ({ kind: 'custom', name, label: name })),
      ].filter((ref) => refKey(ref) !== sourceKey)

      const { targetKey } = await inquirer.prompt<{ targetKey: string }>([
        {
          type: 'list',
          name: 'targetKey',
          message: 'Move them TO which list?',
          choices: targets.map((ref) => ({
            name: `${ref.label} [${ref.kind}]`,
            value: refKey(ref),
          })),
        },
      ])
      const target = targets.find((ref) => refKey(ref) === targetKey)
      if (!target) return

      // 3. plan
      const { updates, unchanged } = buildPlan(
        [...sourceGroup.entries.values()],
        source,
        target
      )
      if (updates.length === 0) {
        console.log(
          `\nNothing to do: all ${unchanged} entries are already in the target state.\n`
        )
        return
      }

      printSummary(noun, source, target, updates, unchanged)

      if (dryRunFlag) {
        console.log('Dry run: no changes were made.\n')
        return
      }

      // 4. confirm
      const { action } = await inquirer.prompt<{
        action: 'apply' | 'dry' | 'cancel'
      }>([
        {
          type: 'list',
          name: 'action',
          message: 'Proceed?',
          default: 'cancel',
          choices: [
            { name: 'Apply changes', value: 'apply' },
            { name: 'Dry run (change nothing)', value: 'dry' },
            { name: 'Cancel', value: 'cancel' },
          ],
        },
      ])
      if (action === 'dry') {
        console.log('\nDry run: no changes were made.\n')
        return
      }
      if (action !== 'apply') {
        console.log('\nCancelled. No changes were made.\n')
        return
      }

      // 5. do it
      console.log()
      const { done, failures, aborted } = await applyPlan(updates)

      console.log(`\nMoved ${done} of ${updates.length} entries.`)
      if (failures.length > 0) {
        console.error(`${failures.length} failed:`)
        for (const f of failures.slice(0, FAILURE_PREVIEW_LIMIT)) {
          console.error(`  • ${f.title}: ${f.reason}`)
        }
        if (failures.length > FAILURE_PREVIEW_LIMIT) {
          console.error(
            `  … and ${failures.length - FAILURE_PREVIEW_LIMIT} more`
          )
        }
      }
      if (aborted) {
        console.error(
          `\nStopped after ${MAX_CONSECUTIVE_FAILURES} consecutive failures. ` +
            `${updates.length - done - failures.length} entries were not attempted.`
        )
      }
      if (failures.length > 0 || aborted) {
        console.log(
          '\nRun the command again to retry. Entries already moved are skipped.\n'
        )
      } else {
        console.log()
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'ExitPromptError') {
        console.log('\nCancelled. No further changes were made.\n')
        return
      }
      console.error(
        `\nSomething went wrong. ${error instanceof Error ? error.message : String(error)}\n`
      )
    }
  }
}
