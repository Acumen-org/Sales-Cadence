import { randomUUID } from 'node:crypto';
import { env } from '../env';
import { prisma } from '../db';
import { getTwentyConnection, getTwentySchema } from '../settings';
import type { TwentyClient } from './client';
import { TwentyGraphqlClient } from './graphql-client';
import { getMockTwentyClient } from './mock-client';
import { mockStoreEnabled, sharedMock } from './mock-store';
import type { CreateNoteInput, UpdateNoteInput, TwentyMeetingSchema, TwentyMeetingRecordInput, TwentyTagField, CreateTaskInput, UpdateTaskInput, EnrichPersonInput, PersonNextActionInput, PersonDndInput, EnrichCompanyInput, TwentyPerson, TwentyCompany, CreatePersonInput, CreateCompanyInput } from './types';
import { blankPerson } from './mock-client';
import { paceCrmRequest } from './pace';

/**
 * CADENCE_DRY_RUN=true: reads pass through, writes are logged (console + TwentyWrite
 * table with dryRun=true) and return fake ids. Nothing reaches Twenty.
 */
export class DryRunTwentyClient implements TwentyClient {
  readonly kind = 'dry-run' as const;
  constructor(private readonly inner: TwentyClient) {}

  private async record(operation: string, objectType: string, payload: unknown, twentyId?: string) {
    // N41: the log line names the write, never its content (note text, contact details): that stays
    // in the TwentyWrite row, which only admins see.
    console.info(`[twenty:dry-run] ${operation} ${objectType}${twentyId ? ` ${twentyId}` : ''}`);
    try {
      await prisma.twentyWrite.create({
        data: { operation, objectType, twentyId: twentyId ?? null, payload: payload as object, dryRun: true },
      });
    } catch (err) {
      console.warn('[twenty:dry-run] could not persist write log', err);
    }
  }

  listPeople: TwentyClient['listPeople'] = (o) => this.inner.listPeople(o);
  getPerson: TwentyClient['getPerson'] = (id) => this.inner.getPerson(id);
  getPeopleByIds: TwentyClient['getPeopleByIds'] = (ids) => this.inner.getPeopleByIds(ids);
  listCompanies: TwentyClient['listCompanies'] = (o) => this.inner.listCompanies(o);
  listWorkspaceMembers: TwentyClient['listWorkspaceMembers'] = () => this.inner.listWorkspaceMembers();
  countRecords: TwentyClient['countRecords'] = (o) => this.inner.countRecords(o);
  getViewPeople: TwentyClient['getViewPeople'] = (id) => this.inner.getViewPeople(id);
  listNotes: TwentyClient['listNotes'] = (o) => this.inner.listNotes(o);
  getNote: TwentyClient['getNote'] = (id) => this.inner.getNote(id);
  listMessages: TwentyClient['listMessages'] = (o) => this.inner.listMessages(o);
  listWebhooks: TwentyClient['listWebhooks'] = () => this.inner.listWebhooks();
  createWebhook: TwentyClient['createWebhook'] = async (input) => ({ id: 'dry-run', targetUrl: input.targetUrl, operations: ['*.*'], description: input.description ?? null });
  getMessage: TwentyClient['getMessage'] = (id) => this.inner.getMessage(id);
  listTasks: TwentyClient['listTasks'] = (o) => this.inner.listTasks(o);
  getTask: TwentyClient['getTask'] = (id) => this.inner.getTask(id);
  listOpportunities: TwentyClient['listOpportunities'] = (o) => this.inner.listOpportunities(o);
  listCalendarEvents: TwentyClient['listCalendarEvents'] = (o) => this.inner.listCalendarEvents(o);
  getCalendarEvent: TwentyClient['getCalendarEvent'] = (id) => this.inner.getCalendarEvent(id);
  introspect: TwentyClient['introspect'] = () => this.inner.introspect();
  nextActionBeforeCleared: TwentyClient['nextActionBeforeCleared'] = (id, since) => this.inner.nextActionBeforeCleared(id, since);
  ping: TwentyClient['ping'] = async () => {
    const r = await this.inner.ping();
    return { ...r, ok: true as const, detail: `${r.detail} (dry run: writes disabled)` };
  };

  async createNote(input: CreateNoteInput) {
    const id = `dry-note-${randomUUID()}`;
    await this.record('createNote', 'note', input, id);
    return { id };
  }
  async updateNote(id: string, patch: UpdateNoteInput) {
    await this.record('updateNote', 'note', { id, ...patch }, id);
  }
  async deleteNote(id: string) {
    await this.record('deleteNote', 'note', { id }, id);
  }
  meetingSchema: TwentyClient['meetingSchema'] = () => this.inner.meetingSchema();
  listMeetingRecords: TwentyClient['listMeetingRecords'] = (schema) => this.inner.listMeetingRecords(schema);
  async saveMeetingRecord(_schema: TwentyMeetingSchema, input: TwentyMeetingRecordInput) {
    const id = input.id ?? `dry-meeting-${randomUUID()}`;
    await this.record('saveMeetingRecord', 'meeting', input, id);
    return { id };
  }
  async deleteMeetingRecord(_schema: TwentyMeetingSchema, id: string) {
    await this.record('deleteMeetingRecord', 'meeting', { id }, id);
  }
  async addSelectOption(field: TwentyTagField, label: string) {
    await this.record('addSelectOption', 'field', { field: field.name, label });
    return null;
  }
  async createTask(input: CreateTaskInput) {
    const id = `dry-task-${randomUUID()}`;
    await this.record('createTask', 'task', input, id);
    return { id };
  }
  async updateTask(id: string, patch: UpdateTaskInput) {
    await this.record('updateTask', 'task', { id, ...patch }, id);
  }
  async deleteTask(id: string) {
    await this.record('deleteTask', 'task', { id }, id);
  }
  async enrichPerson(id: string, patch: EnrichPersonInput, current?: TwentyPerson) {
    const record = current ?? await this.inner.getPerson(id);
    if (!record) throw new Error('This contact no longer exists in the CRM.');
    await this.record('enrichPerson', 'person', { id, ...patch }, id);
    return record;
  }
  async setPersonNextAction(id: string, patch: PersonNextActionInput) {
    await this.record('setPersonNextAction', 'person', { id, ...patch }, id);
  }
  async setPersonDnd(id: string, patch: PersonDndInput) {
    await this.record('setPersonDnd', 'person', { id, ...patch }, id);
  }
  findPeople: TwentyClient['findPeople'] = (q) => this.inner.findPeople(q);
  findCompanies: TwentyClient['findCompanies'] = (q) => this.inner.findCompanies(q);
  /** Nothing is created: the answer is shaped like a person so the move can say what it would have done. */
  async createPerson(input: CreatePersonInput): Promise<TwentyPerson> {
    const id = `dry-person-${randomUUID()}`;
    await this.record('createPerson', 'person', input, id);
    const now = new Date().toISOString();
    return { ...blankPerson(id, now), firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, companyId: input.companyId, ownerMemberId: input.assignedToMemberId, podOwner: input.podOwner };
  }
  async createCompany(input: CreateCompanyInput): Promise<TwentyCompany> {
    const id = `dry-company-${randomUUID()}`;
    await this.record('createCompany', 'company', input, id);
    return { id, name: input.name, domain: input.domain, ownerMemberId: null, industry: null, employees: input.employees, aum: input.aum, city: input.city, linkedinUrl: input.linkedinUrl, updatedAt: new Date().toISOString(), deletedAt: null };
  }
  async deletePerson(id: string) {
    await this.record('deletePerson', 'person', { id }, id);
  }
  async deleteCompany(id: string) {
    await this.record('deleteCompany', 'company', { id }, id);
  }
  async enrichCompany(id: string, patch: EnrichCompanyInput, current?: TwentyCompany) {
    const record = current ?? (await this.inner.listCompanies({ ids: [id], limit: 1 })).items[0];
    if (!record) throw new Error('This account no longer exists in the CRM.');
    await this.record('enrichCompany', 'company', { id, ...patch }, id);
    return record;
  }
}

// globalThis so every Next.js bundle in the process shares one client instance (and its field cache).
const g = globalThis as unknown as { __cadenceTwentyClient?: { key: string; client: TwentyClient } };

/**
 * The client the app should use right now: mock or GraphQL (per settings/env),
 * wrapped in dry-run when CADENCE_DRY_RUN=true.
 */
export async function getTwentyClient(): Promise<TwentyClient> {
  const conn = await getTwentyConnection();
  let base: TwentyClient;
  if (conn.mode === 'mock') {
    // The built-in fake CRM only serves development and the test suites. Without the explicit
    // opt-out a deployment that is misconfigured fails loudly here rather than quietly running
    // an entire sales team against invented contacts.
    if (env().CADENCE_ALLOW_MOCK !== '1') {
      throw new Error('TWENTY_MODE=mock needs CADENCE_ALLOW_MOCK=1. Set TWENTY_MODE=graphql and configure TWENTY_API_URL and TWENTY_API_KEY.');
    }
    // N40: a deployment holding a real CRM API key is a real one: the fake is refused there even
    // with both switches set, so it cannot fill the real tables with invented people.
    if (conn.apiKey) {
      throw new Error('TWENTY_MODE=mock is refused where a CRM API key is configured (env or Settings > CRM). Set TWENTY_MODE=graphql.');
    }
    // Web and worker share the fake's records through the database (mock-store.ts).
    base = mockStoreEnabled() ? sharedMock(getMockTwentyClient()) : getMockTwentyClient();
  } else {
    if (!conn.baseUrl || !conn.apiKey) {
      throw new Error('TWENTY_MODE=graphql but TWENTY_API_URL / TWENTY_API_KEY are not configured (env or Settings > CRM).');
    }
    const schema = await getTwentySchema();
    const key = `${conn.baseUrl}|${conn.apiKey}|${JSON.stringify(schema)}`;
    if (!g.__cadenceTwentyClient || g.__cadenceTwentyClient.key !== key) {
      g.__cadenceTwentyClient = { key, client: new TwentyGraphqlClient({ baseUrl: conn.baseUrl, apiKey: conn.apiKey, schema, pace: () => paceCrmRequest() }) };
    }
    base = g.__cadenceTwentyClient.client;
  }
  return conn.dryRun ? new DryRunTwentyClient(base) : base;
}

export type { TwentyClient } from './client';
