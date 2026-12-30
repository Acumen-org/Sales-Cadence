import type {
  PersonNextActionInput,
  PersonDndInput,
  CreateNoteInput,
  CreateTaskInput,
  Page,
  TwentyCalendarEvent,
  TwentyCompany,
  TwentyIntrospection,
  TwentyMessage,
  TwentyNote,
  TwentyOpportunity,
  TwentyPerson,
  TwentyTask,
  TwentyView,
  TwentyWorkspaceMember,
  UpdateTaskInput,
  UpdateNoteInput,
  TwentyMeetingSchema,
  TwentyMeetingRecordInput,
  TwentyMeetingRecord,
  TwentyTagField,
  EnrichPersonInput,
  EnrichCompanyInput,TwentyWebhook, CreateWebhookInput, CreatePersonInput, CreateCompanyInput, FindPeopleQuery } from './types';

export type ListOptions = {
  /** ISO timestamp; only records updated at or after this instant. */
  updatedSince?: string;
  after?: string | null;
  limit?: number;
};

export type ListPeopleOptions = ListOptions & {
  ids?: string[];
  podOwner?: string;
  companyId?: string;
  /** Words to find in a name, email address or job title; every word has to match. */
  search?: string;
  includeDeleted?: boolean;
  /** Only records soft-deleted at or after this instant. Twenty does not bump updatedAt on delete. */
  deletedSince?: string;
};

/**
 * Everything Cadence needs from Twenty. Two implementations:
 * MockTwentyClient (fixtures, used in development and tests) and
 * TwentyGraphqlClient (real workspace). Writes go through DryRunTwentyClient
 * when CADENCE_DRY_RUN=true.
 */
/** What a connection check found: reachable, and how much is on the other side. */
export type TwentyPing = { ok: true; detail: string; people?: number; members?: number };

export interface TwentyClient {
  readonly kind: 'mock' | 'graphql' | 'dry-run';

  // ---- people & companies ----
  listPeople(opts?: ListPeopleOptions): Promise<Page<TwentyPerson>>;
  getPerson(id: string): Promise<TwentyPerson | null>;
  getPeopleByIds(ids: string[]): Promise<TwentyPerson[]>;
  listCompanies(opts?: ListOptions & { ids?: string[]; deletedSince?: string }): Promise<Page<TwentyCompany>>;
  listWorkspaceMembers(): Promise<TwentyWorkspaceMember[]>;
  /** Live records in Twenty, to compare the cache against; null when the source cannot say. */
  countRecords(object: 'person' | 'company'): Promise<number | null>;
  /** Resolve a saved Twenty view of people to the people it contains. */
  getViewPeople(viewId: string): Promise<{ view: TwentyView; people: TwentyPerson[] }>;

  // ---- activity ----
  listNotes(opts?: ListOptions & { personId?: string }): Promise<Page<TwentyNote>>;
  getNote(id: string): Promise<TwentyNote | null>;
  listMessages(opts?: ListOptions & { personId?: string }): Promise<Page<TwentyMessage>>;

  // ---- webhooks: Twenty's instant path into Cadence ----
  listWebhooks(): Promise<TwentyWebhook[]>;
  createWebhook(input: CreateWebhookInput): Promise<TwentyWebhook>;
  getMessage(id: string): Promise<TwentyMessage | null>;
  listTasks(opts?: ListOptions & { personId?: string }): Promise<Page<TwentyTask>>;
  getTask(id: string): Promise<TwentyTask | null>;
  listOpportunities(opts?: ListOptions & { personId?: string }): Promise<Page<TwentyOpportunity>>;
  /** Events on calendars connected to Twenty, with who is on them. `conferenceUrl` matches a part of the join link. */
  listCalendarEvents(opts?: ListOptions & { startsFrom?: string; startsBefore?: string; conferenceUrl?: string }): Promise<Page<TwentyCalendarEvent>>;
  getCalendarEvent(id: string): Promise<TwentyCalendarEvent | null>;

  // ---- writes (Cadence only edits records it created) ----
  createNote(input: CreateNoteInput): Promise<{ id: string }>;
  /** Only ever a note Cadence wrote (a meeting's record). */
  updateNote(id: string, patch: UpdateNoteInput): Promise<void>;
  deleteNote(id: string): Promise<void>;

  // ---- meetings: the workspace's own Meetings object, when it has one ----
  /** Null when the workspace has no Meetings object. */
  meetingSchema(): Promise<TwentyMeetingSchema | null>;
  /** Create the meeting's record, or update the one Cadence wrote, and link its contacts. */
  saveMeetingRecord(schema: TwentyMeetingSchema, input: TwentyMeetingRecordInput): Promise<{ id: string }>;
  deleteMeetingRecord(schema: TwentyMeetingSchema, id: string): Promise<void>;
  /** Every record of the Meetings object, with the people its Meeting contacts link to. */
  listMeetingRecords(schema: TwentyMeetingSchema): Promise<TwentyMeetingRecord[]>;
  /** Add a tag to a Select or Multi-select field; returns its value, or null if Twenty refused. */
  addSelectOption(field: TwentyTagField, label: string): Promise<string | null>;
  createTask(input: CreateTaskInput): Promise<{ id: string }>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<void>;
  deleteTask(id: string): Promise<void>;
  /** Explicitly reviewed enrichment; unlike task writes, this updates existing CRM records. */
  enrichPerson(id: string, patch: EnrichPersonInput, current?: TwentyPerson): Promise<TwentyPerson>;
  enrichCompany(id: string, patch: EnrichCompanyInput, current?: TwentyCompany): Promise<TwentyCompany>;
  /** A person's Next Action and Next Action Due Date, kept in step with Cadence's next action. */
  setPersonNextAction(id: string, patch: PersonNextActionInput): Promise<void>;
  /** The person's Do not contact field (D6): every opt-out of a CRM person sets it. */
  setPersonDnd(id: string, patch: PersonDndInput): Promise<void>;
  /** The Next Action and its date a person had before they were cleared, since then; null when the CRM's timeline does not say. */
  nextActionBeforeCleared(id: string, since: Date): Promise<PersonNextActionInput | null>;

  // ---- Move to CRM: the only records Cadence creates, and the only ones undo may delete ----
  /** Live people matching any email, phone (E.164), LinkedIn profile or sandbox id given. */
  findPeople(q: FindPeopleQuery): Promise<TwentyPerson[]>;
  /** Live companies with this domain or this exact name. */
  findCompanies(q: { domain?: string | null; name?: string | null }): Promise<TwentyCompany[]>;
  createPerson(input: CreatePersonInput): Promise<TwentyPerson>;
  createCompany(input: CreateCompanyInput): Promise<TwentyCompany>;
  /** Soft delete, as Twenty's own delete does. Only ever a record Cadence created (undo). */
  deletePerson(id: string): Promise<void>;
  deleteCompany(id: string): Promise<void>;

  // ---- schema ----
  introspect(): Promise<TwentyIntrospection>;
  /** Cheap connectivity check; throws with a readable message on failure. */
  ping(): Promise<TwentyPing>;
}

/** Iterate every page of a paginated list. */
export async function* paginate<T>(
  fetchPage: (after: string | null) => Promise<Page<T>>,
  maxPages = 1000,
): AsyncGenerator<T, void, undefined> {
  let after: string | null = null;
  const cursors = new Set<string>();
  for (let i = 0; i < maxPages; i++) {
    const page: Page<T> = await fetchPage(after);
    for (const item of page.items) yield item;
    if (!page.hasNextPage) return;
    if (!page.endCursor || cursors.has(page.endCursor)) throw new Error('CRM paging did not advance; sync is incomplete.');
    cursors.add(page.endCursor);
    after = page.endCursor;
  }
  throw new Error(`CRM paging exceeded ${maxPages} pages; sync is incomplete.`);
}

export async function collectAll<T>(fetchPage: (after: string | null) => Promise<Page<T>>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of paginate(fetchPage)) out.push(item);
  return out;
}
