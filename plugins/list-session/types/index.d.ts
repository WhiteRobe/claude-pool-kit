/** One session as the table lists it. */
export type Session = {
  /** The session's full id; its transcript is `<id>.jsonl`. */
  id: string
  /** When its last message was written, ISO; empty for a session with no message. */
  last: string
  /** How many prompts the person sent; 0 until the full listing has read the transcript. */
  rounds: number
  /** The folder the session ran in. */
  cwd: string
  /** The name the person gave it, else the title Claude made for it; empty when it has neither. */
  name: string
  /** Its first prompt, on one line; empty until the full listing has read the transcript. */
  title: string
  /** Its last prompt, on one line; stands in for a missing name until the opening one is known. */
  recent: string
  /** What it takes on disk: the transcript and every folder kept beside it for it, in KB. */
  kb: number
  /** A live process has it open, so its files must stay where they are. */
  live: boolean
}

/** The sessions listed, and whether the slow part of the listing (rounds, opening prompt) has run. */
export type SessionList = {
  sessions: Session[]
  full: boolean
}

/** What the table is ordered by: the last message, newest first, or what it takes on disk, largest first. */
export type SortBy = 'time' | 'size'

declare module 'claude-code' {
  interface PluginState {
    'list-session': {
      list: Shaped<SessionList>
      ticked: Shaped<string[]>
      sortBy: Shaped<SortBy>
      /** The id of the session the focus ring is on; empty before the ring has landed on a row. */
      ring: Shaped<string>
    }
  }
}
