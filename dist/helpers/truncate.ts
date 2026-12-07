import cliTruncate from 'cli-truncate'
import process from 'process'

const RESERVED_COLUMNS = 5
const MIN_TRUNCATE_WIDTH = 10

/**
 * Truncate text (No line break).
 * When stdout is not a terminal (cron, pipes, redirected logs) there is no
 * width to truncate to, so the full line is printed.
 * @param str - Long text to truncate
 */
export function responsive_output(str: string) {
  const columns = process.stdout.columns

  if (!process.stdout.isTTY || !Number.isFinite(columns) || columns <= 0) {
    console.log(str)
    return
  }

  // Clamp so very narrow terminals never produce a zero or negative width
  const width = Math.max(columns - RESERVED_COLUMNS, MIN_TRUNCATE_WIDTH)
  console.log(cliTruncate(str, width))
}
