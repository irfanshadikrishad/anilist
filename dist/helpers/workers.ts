import fs from 'fs'
import { readdir, writeFile } from 'fs/promises'
import inquirer from 'inquirer'
import { createRequire } from 'module'
import open from 'open'
import { homedir } from 'os'
import Papa from 'papaparse'
import { join } from 'path'
import process from 'process'
import Spinner from 'tiny-spinner'
import { Auth } from './auth.js'
import { fetcher } from './fetcher.js'
import { colorize } from './lib/colorize.js'
import {
  rate_limit_time_ms,
  symbol_done,
  symbol_fail,
} from './lib/constants.js'
import {
  deleteActivityMutation,
  saveAnimeWithProgressMutation,
} from './mutations.js'
import { animeSearchQuery } from './queries.js'
import { responsive_output } from './truncate.js'
import {
  Activity,
  AniDBAnimeEntry,
  AniListMediaStatus,
  AnimeSearchResponse,
  DateMonthYear,
  DeleteActivityResponse,
  EntryResult,
  MALAnimeStatus,
  MALMangaStatus,
  MediaWithProgress,
  MissedEntry,
  SaveMediaListEntryResponse,
  TheActivity,
  User,
} from './types.js'

const aniListEndpoint = `https://graphql.anilist.co`
const redirectUri = 'https://anilist.co/api/v2/oauth/pin'
const spinner = new Spinner()

function getTitle(title: { english?: string; romaji?: string }) {
  return title?.english || title?.romaji || '???'
}

function formatDateObject(
  dateObj: { day?: number; month?: number; year?: number } | null
) {
  if (!dateObj) return 'null'
  return (
    [dateObj.day, dateObj.month, dateObj.year].filter(Boolean).join('/') ||
    'null'
  )
}

function getNextSeasonAndYear() {
  const currentMonth = new Date().getMonth() + 1
  const currentYear = new Date().getFullYear()

  let nextSeason: string
  let nextYear: number

  // Determine the current season
  if (currentMonth >= 12 || currentMonth <= 2) {
    nextSeason = 'SPRING'
    nextYear = currentMonth === 12 ? currentYear + 1 : currentYear
  } else if (currentMonth >= 3 && currentMonth <= 5) {
    nextSeason = 'SUMMER'
    nextYear = currentYear
  } else if (currentMonth >= 6 && currentMonth <= 8) {
    nextSeason = 'FALL'
    nextYear = currentYear
  } else if (currentMonth >= 9 && currentMonth <= 11) {
    nextSeason = 'WINTER'
    nextYear = currentYear + 1
  }

  return { nextSeason, nextYear }
}

function removeHtmlAndMarkdown(input: string) {
  if (input) {
    input = input.replace(/<\/?[^>]+(>|$)/g, '')
    input = input.replace(/(^|\n)#{1,6}\s+(.+?)(\n|$)/g, '$2 ')
    input = input.replace(/(\*\*|__)(.*?)\1/g, '$2')
    input = input.replace(/(\*|_)(.*?)\1/g, '$2')
    input = input.replace(/`(.+?)`/g, '$1')
    input = input.replace(/\[(.*?)\]\(.*?\)/g, '$1')
    input = input.replace(/!\[(.*?)\]\(.*?\)/g, '$1')
    input = input.replace(/(^|\n)>\s+(.+?)(\n|$)/g, '$2 ')
    input = input.replace(/(^|\n)-\s+(.+?)(\n|$)/g, '$2 ')
    input = input.replace(/(^|\n)\d+\.\s+(.+?)(\n|$)/g, '$2 ')
    input = input.replace(/(^|\n)\s*([-*_]){3,}\s*(\n|$)/g, '$1')
    input = input.replace(/~~(.*?)~~/g, '$1')
    input = input.replace(/\s+/g, ' ').trim()
  }
  return input
}
function getDownloadFolderPath(): string {
  const homeDirectory = homedir()

  // Determine the Downloads folder path based on the platform
  if (process.platform === 'win32') {
    return join(homeDirectory, 'Downloads')
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    return join(homeDirectory, 'Downloads')
  }

  return homeDirectory
}

function getFormattedDate(): string {
  const date = new Date()

  const day = String(date.getDate()).padStart(2, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const year = date.getFullYear()

  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')

  // Format as DD-MM-YYYY-HH-MM
  return `${day}-${month}-${year}-${hours}-${minutes}`
}

/**
 * Export JSON as JSON
 * @param js0n
 * @param dataType (eg: anime|manga)
 */
async function saveJSONasJSON(js0n: object, dataType: string): Promise<void> {
  try {
    const jsonData = JSON.stringify(js0n, null, 2)
    const path = await saveToPath(dataType, '.json')
    await writeFile(path, jsonData, 'utf8')
    console.log(`\nSaved as JSON successfully.`)

    open(getDownloadFolderPath())
  } catch (error) {
    console.error('\nError saving JSON data:', error)
  }
}

/**
 * Export JSON as CSV
 * @param js0n
 * @param dataType (eg: anime|manga)
 */
async function saveJSONasCSV(
  js0n: MediaWithProgress[],
  dataType: string
): Promise<void> {
  try {
    const js0n_WTAS = js0n.map(({ title, ...rest }) => ({
      ...rest,
      title: getTitle(title),
    }))
    const csvData = Papa.unparse(js0n_WTAS)
    const path = await saveToPath(dataType, '.csv')
    await writeFile(path, csvData, 'utf8')
    console.log(`\nSaved as CSV successfully.`)

    open(getDownloadFolderPath())
  } catch (error) {
    console.error('\nError saving CSV data:', error)
  }
}
async function saveJSONasXML(js0n: MediaWithProgress[], data_type: 0 | 1) {
  try {
    const xmlContent =
      data_type === 0 ? createAnimeListXML(js0n) : createMangaListXML(js0n)
    const path = await saveToPath(data_type === 0 ? 'anime' : 'manga', '.xml')
    await writeFile(path, await xmlContent, 'utf8')
    console.log(`\nGenerated XML for MyAnimeList.`)

    open(getDownloadFolderPath())
  } catch (error) {
    console.error(`Error saving XML data:`, error)
  }
}
async function listFilesInDownloadFolder(): Promise<string[]> {
  const downloadFolderPath = getDownloadFolderPath()
  const files = await readdir(downloadFolderPath)
  return files
}
async function selectFile(fileType: string): Promise<string> {
  try {
    const files = await listFilesInDownloadFolder()
    console.log(getDownloadFolderPath())

    // Filter to include only files, not directories, with the specified extension
    const onlyFiles = files.filter((file) => {
      const filePath = `${getDownloadFolderPath()}/${file}` // Adjust this to the correct path
      const isFile = fs.lstatSync(filePath).isFile() // Check if it's a file
      return isFile && file.endsWith(fileType)
    })

    if (onlyFiles.length > 0) {
      const answers = await inquirer.prompt([
        {
          type: 'list',
          name: 'fileName',
          message: 'Select a file to import:',
          choices: onlyFiles,
        },
      ])

      return answers.fileName
    } else {
      console.error(
        `\nNo importable ${fileType} file(s) found in download folder.`
      )
      return null
    }
  } catch (error) {
    console.error('\nError selecting file:', error)
    return null
  }
}

function createAnimeXML(
  malId: number,
  progress: number,
  status: MALAnimeStatus,
  episodes: number,
  title: string,
  format: string
): string {
  return `
    <anime>
      <series_animedb_id>${malId}</series_animedb_id>
      <series_title><![CDATA[${title}]]></series_title>
      <series_type>${format}</series_type>
      <series_episodes>${episodes}</series_episodes>
      <my_id>0</my_id>
      <my_watched_episodes>${progress}</my_watched_episodes>
      <my_start_date>0000-00-00</my_start_date>
      <my_finish_date>0000-00-00</my_finish_date>
      <my_score>0</my_score>
      <my_storage_value>0.00</my_storage_value>
      <my_status>${status}</my_status>
      <my_comments><![CDATA[]]></my_comments>
      <my_times_watched>0</my_times_watched>
      <my_rewatch_value></my_rewatch_value>
      <my_priority>LOW</my_priority>
      <my_tags><![CDATA[]]></my_tags>
      <my_rewatching>0</my_rewatching>
      <my_rewatching_ep>0</my_rewatching_ep>
      <my_discuss>0</my_discuss>
      <my_sns>default</my_sns>
      <update_on_import>1</update_on_import>
    </anime>`
}
function createMangaXML(
  malId: number,
  progress: number,
  status: MALMangaStatus,
  chapters: number,
  title: string
): string {
  return `
    <manga>
      <manga_mangadb_id>${malId}</manga_mangadb_id>
      <manga_title><![CDATA[${title ? title : 'unknown'}]]></manga_title>
      <manga_volumes>0</manga_volumes>
      <manga_chapters>${chapters ? chapters : 0}</manga_chapters>
      <my_id>0</my_id>
      <my_read_chapters>${progress}</my_read_chapters>
      <my_start_date>0000-00-00</my_start_date>
      <my_finish_date>0000-00-00</my_finish_date>
      <my_score>0</my_score>
      <my_status>${status}</my_status>
      <my_reread_value></my_reread_value>
      <my_priority>LOW</my_priority>
      <my_rereading>0</my_rereading>
      <my_discuss>0</my_discuss>
      <update_on_import>1</update_on_import>
    </manga>`
}

async function createAnimeListXML(
  mediaWithProgress: MediaWithProgress[]
): Promise<string> {
  const statusMap = {
    PLANNING: MALAnimeStatus.PLAN_TO_WATCH,
    COMPLETED: MALAnimeStatus.COMPLETED,
    CURRENT: MALAnimeStatus.WATCHING,
    PAUSED: MALAnimeStatus.ON_HOLD,
    DROPPED: MALAnimeStatus.DROPPED,
  }

  // Filter out anime without malId
  const filteredMedia = mediaWithProgress.filter((anime) => anime.malId)

  const xmlEntries = filteredMedia.map((anime) => {
    const malId = anime.malId
    const progress = anime.progress
    const episodes = anime.episodes
    const title = getTitle(anime.title)
    const status = statusMap[anime.status as keyof typeof statusMap]
    const format = anime.format ? anime.format : ''

    return createAnimeXML(malId, progress, status, episodes, title, format)
  })

  return `<myanimelist>
            <myinfo>
              <user_id/>
              <user_name>${await Auth.MyUserName()}</user_name>
              <user_export_type>1</user_export_type>
              <user_total_anime>0</user_total_anime>
              <user_total_watching>0</user_total_watching>
              <user_total_completed>0</user_total_completed>
              <user_total_onhold>0</user_total_onhold>
              <user_total_dropped>0</user_total_dropped>
              <user_total_plantowatch>0</user_total_plantowatch>
            </myinfo>
            \n${xmlEntries.join('\n')}\n
          </myanimelist>`
}

async function createMangaListXML(
  mediaWithProgress: MediaWithProgress[]
): Promise<string> {
  const statusMap = {
    PLANNING: MALMangaStatus.PLAN_TO_READ,
    COMPLETED: MALMangaStatus.COMPLETED,
    CURRENT: MALMangaStatus.READING,
    PAUSED: MALMangaStatus.ON_HOLD,
    DROPPED: MALMangaStatus.DROPPED,
  }

  // Filter out manga without malId
  const filteredMedia = mediaWithProgress.filter((manga) => manga.malId)

  const xmlEntries = filteredMedia.map((manga) => {
    const malId = manga.malId
    const progress = manga.progress
    const chapters = manga.chapters
    const title = getTitle(manga.title)
    const status = statusMap[manga.status as keyof typeof statusMap]

    return createMangaXML(malId, progress, status, chapters, title)
  })

  return `<myanimelist>
            <myinfo>
              <user_id/>
              <user_name>${await Auth.MyUserName()}</user_name>
              <user_export_type>2</user_export_type>
              <user_total_manga>5</user_total_manga>
              <user_total_reading>1</user_total_reading>
              <user_total_completed>1</user_total_completed>
              <user_total_onhold>1</user_total_onhold>
              <user_total_dropped>1</user_total_dropped>
              <user_total_plantoread>1</user_total_plantoread>
            </myinfo>
            \n${xmlEntries.join('\n')}\n
          </myanimelist>`
}

function getCurrentPackageVersion(): string | null {
  const require = createRequire(import.meta.url)
  const packageJson = require('../../package.json')
  const version = packageJson.version

  return version || null
}

function timestampToTimeAgo(timestamp: number) {
  const now = Math.floor(Date.now() / 1000)
  const elapsed = now - timestamp

  if (elapsed < 60) {
    return `${elapsed} second${elapsed === 1 ? '' : 's'} ago`
  } else if (elapsed < 3600) {
    const minutes = Math.floor(elapsed / 60)
    return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  } else if (elapsed < 86400) {
    const hours = Math.floor(elapsed / 3600)
    return `${hours} hour${hours === 1 ? '' : 's'} ago`
  } else if (elapsed < 2592000) {
    const days = Math.floor(elapsed / 86400)
    return `${days} day${days === 1 ? '' : 's'} ago`
  } else if (elapsed < 31536000) {
    const months = Math.floor(elapsed / 2592000)
    return `${months} month${months === 1 ? '' : 's'} ago`
  } else {
    const years = Math.floor(elapsed / 31536000)
    return `${years} year${years === 1 ? '' : 's'} ago`
  }
}

const anidbToanilistMapper = async (
  romanjiName: string,
  year: number,
  englishName?: string
): Promise<number | null> => {
  const fetchAnime = async (search: string) => {
    try {
      const response: AnimeSearchResponse = await fetcher(animeSearchQuery, {
        search,
        perPage: 50,
      })

      return response.data?.Page.media || []
    } catch (error) {
      console.error('Error fetching AniList data:', error)
      return []
    }
  }

  // Search using romanjiName first
  let results = await fetchAnime(romanjiName)

  // If no results, fallback to englishName
  if (!results.length && englishName) {
    results = await fetchAnime(englishName)
  }

  // Match using year
  for (const anime of results) {
    if (anime.startDate.year === year) {
      return anime.id
    }
  }

  return null
}

function activityBy(activity: TheActivity, count?: number): string {
  const countStr = `[${count ? count : '?'}]`.padEnd(6)
  if (activity?.messenger?.name) {
    return `${countStr}${activity.messenger.name} ${colorize.Metal('>>')} messaged ${activity.recipient.name}`
  } else if (activity?.media?.title?.userPreferred) {
    if (activity.progress) {
      return `${countStr}${activity.user.name} ${colorize.Metal('>>')} ${activity.status} ${activity.progress} of ${activity.media.title.userPreferred}`
    } else {
      return `${countStr}${activity.user.name} ${colorize.Metal('>>')} ${activity.status} ${activity.media.title.userPreferred}`
    }
  } else if (activity?.user?.name) {
    return `${countStr}${activity.user.name}`
  } else {
    return `${countStr}???`
  }
}

/**
 * Extract the save file path
 * @param data_type - anime|manga
 * @param file_format - save format (eg: .json|.csv)
 * @returns string of file path
 */
async function saveToPath(data_type: string, file_format: string) {
  return join(
    getDownloadFolderPath(),
    `${await Auth.MyUserName()}@irfanshadikrishad-anilist-${data_type}-${getFormattedDate()}.${file_format}`
  )
}

function simple_date_format(date: DateMonthYear) {
  if (!date.day && !date.month && !date.year) {
    return `null`
  }
  return `${date?.day}/${date?.month}/${date?.year}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function handle_rate_limit_retry(retryCount: number): Promise<void> {
  let seconds = 2 ** retryCount * 1000
  const maxWait = 60 * 1000
  seconds = Math.min(seconds, maxWait)

  spinner.start(`Rate limit reached. Retrying in ${seconds / 1000} sec...`)

  let remainingTime = seconds / 1000
  const interval = setInterval(() => {
    remainingTime--
    spinner.update(`Rate limit reached. Retrying in ${remainingTime} sec...`)
    if (remainingTime <= 0) clearInterval(interval)
  }, 1000)

  await sleep(seconds)
  clearInterval(interval)
  spinner.stop()
}

function formatDate(timestamp?: number): string {
  return timestamp ? new Date(timestamp * 1000).toUTCString() : 'N/A'
}

function logUserDetails(
  user: User,
  followersCount: number,
  followingCount: number
) {
  console.log('\nUser Information:')
  console.table({
    'ID': user.id,
    'Name': user.name,
    'Site URL': user.siteUrl,
    'Donator Tier': user.donatorTier,
    'Donator Badge': user.donatorBadge,
    'Account Created': formatDate(user.createdAt),
    'Account Updated': formatDate(user.updatedAt),
    'Blocked': user.isBlocked,
    'isFollower': user.isFollower,
    'isFollowing': user.isFollowing,
    'Profile Color': user.options?.profileColor || 'N/A',
    'Timezone': user.options?.timezone || 'N/A',
    'Followers': followersCount,
    'Following': followingCount,
  })

  console.log('\nAnime Statistics:')
  console.table({
    'Count': user.statistics?.anime?.count || 0,
    'Episodes Watched': user.statistics?.anime?.episodesWatched || 0,
    'Minutes Watched': user.statistics?.anime?.minutesWatched || 0,
  })

  console.log('\nManga Statistics:')
  console.table({
    'Count': user.statistics?.manga?.count || 0,
    'Chapters Read': user.statistics?.manga?.chaptersRead || 0,
    'Volumes Read': user.statistics?.manga?.volumesRead || 0,
  })
}

/**
 * Dispatch to exactly one handler out of a set of mutually-exclusive options
 * (eg: --anime/--manga, --follow/--unfollow/--inactive), optionally requiring login.
 */
export async function dispatchOneOf(
  options: { flag: boolean; name: string; handler: () => Promise<unknown> }[],
  { requireLogin = false }: { requireLogin?: boolean } = {}
) {
  const selected = options.filter(({ flag }) => flag)
  if (selected.length !== 1) {
    const names = options.map(({ name }) => `--${name}`)
    const optionList =
      names.length <= 2
        ? names.join(' or ')
        : `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
    console.error(`\nMust select an option, either ${optionList}`)
    return
  }
  if (requireLogin && !(await Auth.isLoggedIn())) {
    console.error(`\nPlease login to use this feature.`)
    return
  }
  await selected[0].handler()
}

/**
 * Deletes a single activity and returns whether the API reported it as deleted.
 */
export async function deleteActivity(id: number): Promise<boolean> {
  const deleteResponse: DeleteActivityResponse = await fetcher(
    deleteActivityMutation,
    { id }
  )

  return Boolean(deleteResponse?.data?.DeleteActivity?.deleted)
}

/**
 * Deletes every activity in the page (skipping entries without an id),
 * logging progress and respecting the rate limit.
 * Returns the updated running total.
 */
export async function deleteActivities(
  activities: Activity[],
  totalCount: number
): Promise<number> {
  let count = 0

  for (const act of activities) {
    if (!act?.id) continue

    const isDeleted = await deleteActivity(act.id)
    count++
    totalCount++

    console.log(
      `[${count}/${activities.length}/${totalCount}]\t${act.id} ${
        isDeleted ? symbol_done : symbol_fail
      }`
    )

    // Avoiding rate-limit
    await sleep(rate_limit_time_ms)
  }

  return totalCount
}

function getStatus(anidbStatus: string, episodesSeen: string | number) {
  if (anidbStatus === 'complete') {
    return AniListMediaStatus.COMPLETED
  } else if (anidbStatus === 'incomplete' && Number(episodesSeen) > 0) {
    return AniListMediaStatus.CURRENT
  } else {
    return AniListMediaStatus.PLANNING
  }
}

/**
 * Maps a single AniDB entry to AniList and saves it.
 * `nextCount` is the running success counter value to display if the save succeeds.
 * Pushes unmapped entries into `missed`.
 */
async function processAnimeEntry(
  anime: AniDBAnimeEntry,
  nextCount: number,
  missed: MissedEntry[]
): Promise<EntryResult> {
  const anidbId: number = anime.id
  const released: string = anime.broadcastDate // DD-MM-YYYY (eg: "23.07.2016")
  const status: string = anime.status
  // const type = anime.type
  const totalEpisodes = anime.totalEpisodes
  const ownEpisodes = anime.ownEpisodes
  const romanjiName = anime.romanjiName
  const englishName = anime.englishName

  const anilistId = await anidbToanilistMapper(
    romanjiName,
    Number(released.split('.')[2]),
    englishName
  )

  if (!anilistId) {
    missed.push({
      anidbId: anidbId,
      englishTitle: englishName,
      romajiTitle: romanjiName,
    })
    return 'missed'
  }

  try {
    const saveResponse: SaveMediaListEntryResponse = await fetcher(
      saveAnimeWithProgressMutation,
      {
        mediaId: anilistId,
        progress: Number(ownEpisodes) - 2,
        status: getStatus(status, ownEpisodes),
        hiddenFromStatusLists: false,
        private: false,
      }
    )

    const entryId = saveResponse?.data?.SaveMediaListEntry?.id
    if (!entryId) return 'skipped'

    responsive_output(
      `[${nextCount}]\t${entryId} ${symbol_done}\t${anidbId}\t${anilistId}\t(${ownEpisodes}/${totalEpisodes})\t${status}–>${getStatus(status, ownEpisodes)}`
    )
    return 'saved'
  } catch (error) {
    console.error(
      `${symbol_fail} Error processing AniDB ID ${anidbId}: ${(error as Error).message}`
    )
    return 'skipped'
  }
}

/**
 * Processes the whole anime list, prints the summary,
 * and exports unmapped entries to JSON.
 */
export async function processAnimeList(
  animeList: AniDBAnimeEntry[]
): Promise<void> {
  let count = 0
  let iteration = 0
  const missed: MissedEntry[] = []

  for (const anime of animeList) {
    iteration++
    const result = await processAnimeEntry(anime, count + 1, missed)
    if (result === 'saved') count++
  }

  responsive_output(
    `\nAccuracy: ${(((animeList.length - missed.length) / animeList.length) * 100).toFixed(2)}%\tTotal Processed: ${iteration}\tMissed: ${missed.length}`
  )

  if (missed.length > 0) {
    responsive_output(
      `${symbol_fail} Exporting missed entries to JSON file, Please add them manually.`
    )
    await saveJSONasJSON(missed, 'anidb-missed')
  }
}

export {
  activityBy,
  anidbToanilistMapper,
  aniListEndpoint,
  createAnimeListXML,
  createAnimeXML,
  createMangaListXML,
  createMangaXML,
  formatDateObject,
  getCurrentPackageVersion,
  getDownloadFolderPath,
  getFormattedDate,
  getNextSeasonAndYear,
  getTitle,
  handle_rate_limit_retry,
  logUserDetails,
  redirectUri,
  removeHtmlAndMarkdown,
  saveJSONasCSV,
  saveJSONasJSON,
  saveJSONasXML,
  saveToPath,
  selectFile,
  simple_date_format,
  sleep,
  timestampToTimeAgo,
}
