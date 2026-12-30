import { describe, expect, it } from 'vitest';
import { TwentyApiError, TwentyGraphqlClient, translateViewFilter } from '@/lib/twenty/graphql-client';
import { defaultTwentySchema, mergeTwentySchema } from '@/lib/twenty/twenty-schema';

type Call = { url: string; query: string; variables: Record<string, unknown> };

const ALL_FIELDS = [
  'id', 'name', 'emails', 'phones', 'linkedinLink', 'jobTitle', 'city', 'companyId', 'company', 'dnd', 'podOwner', 'assignedToId', 'tags', 'leadSource',
  'tier', 'contactType', 'listCategory', 'pipelineStageField', 'nextAction', 'nextActionDueDate', 'nextStep', 'lastNote', 'meetingTime',
  'createdAt', 'updatedAt', 'deletedAt', 'title', 'bodyV2', 'createdBy', 'noteTargets', 'text', 'subject', 'receivedAt', 'messageThreadId', 'messageParticipants',
  'status', 'dueAt', 'assigneeId', 'taskTargets', 'stage', 'pointOfContactId', 'userEmail', 'timeZone', 'domainName', 'cadenceTaskId',
];

/** Build a client whose fetch answers from a handler; records every call. */
function fakeClient(handler: (call: Call) => unknown, opts: { schema?: ReturnType<typeof mergeTwentySchema>; fieldsWithout?: string[]; fieldsWith?: string[] } = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    const call = { url: String(url), query: body.query, variables: body.variables ?? {} };
    calls.push(call);
    if (call.query.includes('__type')) {
      const fields = [...ALL_FIELDS, ...(opts.fieldsWith ?? [])].filter((f) => !(opts.fieldsWithout ?? []).includes(f)).map((name) => ({ name }));
      return new Response(JSON.stringify({ data: { __type: { fields } } }), { status: 200 });
    }
    const result = handler(call);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200 });
  }) as typeof fetch;
  const client = new TwentyGraphqlClient({ baseUrl: 'https://twenty.example.com/', apiKey: 'k', schema: opts.schema ?? mergeTwentySchema(), fetchImpl });
  return { client, calls };
}

const rawPerson = {
  id: 'p-1',
  name: { firstName: 'Nina', lastName: 'Halvorsen' },
  emails: { primaryEmail: 'nina@acme.example' },
  phones: { primaryPhoneNumber: '7946 1001', primaryPhoneCallingCode: '+44' },
  linkedinLink: { primaryLinkUrl: 'https://linkedin.com/in/nina' },
  jobTitle: 'VP Operations',
  companyId: 'c-1',
  company: { id: 'c-1', name: 'Acme Logistics' },
  dnd: null,
  podOwner: 'ALISA',
  assignedToId: 'wm-1',
  tags: ['KANBAN_OPPORTUNITY'],
  leadSource: ['FPA_WISCONSIN_JULY_2026'],
  tier: 'LEVEL_2',
  contactType: ['PROSPECT'],
  listCategory: 'MONTHLY',
  nextAction: 'FU-2',
  nextActionDueDate: '2026-09-12',
  nextStep: 'EMAIL',
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
  deletedAt: null,
};

describe('TwentyGraphqlClient', () => {
  it('filters account sync in Twenty using the mapped company relation', async () => {
    const { client, calls } = fakeClient(() => ({ data: { people: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }), { schema: mergeTwentySchema({ person: { companyId: 'accountId' } }) });
    await client.listPeople({ companyId: 'account-7' });
    expect(calls.find((c) => c.query.includes('people('))?.variables.filter).toEqual({ accountId: { eq: 'account-7' } });
  });
  it('lists people with a since filter, paginates, and normalises records', async () => {
    const { client, calls } = fakeClient((call) => {
      if (call.query.includes('people(')) {
        return { data: { people: { edges: [{ node: rawPerson, cursor: 'c1' }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } };
      }
      throw new Error(`unexpected query ${call.query}`);
    });
    const page = await client.listPeople({ updatedSince: '2026-08-31T00:00:00.000Z', limit: 10 });
    expect(page.hasNextPage).toBe(true);
    expect(page.endCursor).toBe('c1');
    const p = page.items[0];
    expect(p).toMatchObject({
      id: 'p-1',
      firstName: 'Nina',
      email: 'nina@acme.example',
      phone: '+44 7946 1001',
      companyName: 'Acme Logistics',
      podOwner: 'ALISA',
      ownerMemberId: 'wm-1',
      dnd: false,
      tags: ['KANBAN_OPPORTUNITY'],
      leadSource: ['FPA_WISCONSIN_JULY_2026'],
      tier: 'LEVEL_2',
      contactType: ['PROSPECT'],
      listCategory: 'MONTHLY',
      nextAction: 'FU-2',
      nextActionDueDate: '2026-09-12',
      nextStep: 'EMAIL',
    });
    // Fields the workspace does not have are trimmed from the selection and read as null.
    expect(p.recordingUrl).toBeNull();
    expect(p.bookingId).toBeNull();
    const listCall = calls.find((c) => c.query.includes('people('))!;
    expect(listCall.url).toBe('https://twenty.example.com/graphql');
    expect(listCall.variables.filter).toEqual({ updatedAt: { gte: '2026-08-31T00:00:00.000Z' } });
    expect(listCall.variables.first).toBe(10);
    expect(listCall.query).not.toContain('salesCallRecordingLink');
    expect(listCall.query).toContain('podOwner');
    expect(listCall.query).toContain('assignedToId');
    expect(listCall.query).toContain('nextActionDueDate');
  });

  it('honours renamed fields from the mapping', async () => {
    const schema = mergeTwentySchema({ person: { dnd: 'doNotContact', assignedToId: 'accountOwnerId' } });
    const { client, calls } = fakeClient(
      () => ({ data: { people: { edges: [{ node: { ...rawPerson, doNotContact: true, accountOwnerId: 'wm-9' } }], pageInfo: { hasNextPage: false, endCursor: null } } } }),
      { schema, fieldsWithout: ['dnd', 'assignedToId'] },
    );
    // pretend the workspace has the renamed fields
    const origFetch = client as unknown as { fetchImpl: typeof fetch };
    void origFetch;
    const page = await client.listPeople({ ids: ['p-1'] });
    const call = calls.find((c) => c.query.includes('people('))!;
    expect(call.variables.filter).toEqual({ id: { in: ['p-1'] } });
    expect(page.items[0].ownerMemberId).toBe('wm-9');
  });

  it('creates a note then its target, and updates/deletes tasks with the mapped names', async () => {
    const { client, calls } = fakeClient((call) => {
      if (call.query.includes('createNote(')) return { data: { createNote: { id: 'n-1' } } };
      if (call.query.includes('createNoteTarget(')) return { data: { createNoteTarget: { id: 'nt-1' } } };
      if (call.query.includes('createTask(')) return { data: { createTask: { id: 't-1' } } };
      if (call.query.includes('createTaskTarget(')) return { data: { createTaskTarget: { id: 'tt-1' } } };
      if (call.query.includes('updateTask(')) return { data: { updateTask: { id: 't-1' } } };
      if (call.query.includes('deleteTask(')) return { data: { deleteTask: { id: 't-1' } } };
      throw new Error(`unexpected ${call.query}`);
    });
    expect(await client.createNote({ title: '[Cadence] Email 1 sent by Alisa', bodyMarkdown: 'body', personId: 'p-1' })).toEqual({ id: 'n-1' });
    const noteCall = calls.find((c) => c.query.includes('createNote('))!;
    expect(noteCall.variables.data).toEqual({ title: '[Cadence] Email 1 sent by Alisa', bodyV2: { markdown: 'body' } });
    const targetCall = calls.find((c) => c.query.includes('createNoteTarget('))!;
    expect(targetCall.variables.data).toEqual({ noteId: 'n-1', personId: 'p-1' });

    expect(await client.createTask({ title: 'Cadence: Email 1 - Nina', personId: 'p-1', dueAt: '2026-09-07T08:00:00.000Z', assigneeMemberId: 'wm-1', cadenceTaskId: 'ct-1' })).toEqual({ id: 't-1' });
    const taskCall = calls.find((c) => c.query.includes('createTask('))!;
    expect(taskCall.variables.data).toMatchObject({ title: 'Cadence: Email 1 - Nina', status: 'TODO', dueAt: '2026-09-07T08:00:00.000Z', assigneeId: 'wm-1', cadenceTaskId: 'ct-1' });
    await client.updateTask('t-1', { status: 'DONE' });
    expect(calls.find((c) => c.query.includes('updateTask('))!.variables).toEqual({ id: 't-1', data: { status: 'DONE' } });
    await client.deleteTask('t-1');
    expect(calls.find((c) => c.query.includes('deleteTask('))!.variables).toEqual({ id: 't-1' });
  });

  it('lifts notes and messages for a person through their target/participant tables', async () => {
    const { client, calls } = fakeClient((call) => {
      if (call.query.includes('noteTargets(')) {
        return { data: { noteTargets: { edges: [{ node: { note: { id: 'n-1', title: '[CALL] Outbound Call by tw_alisa', bodyV2: { markdown: 'Complete note content\nSecond paragraph with **details**.' }, createdBy: { workspaceMemberId: 'wm-1', name: 'Alisa' }, noteTargets: { edges: [{ node: { personId: 'p-1' } }] }, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' } } }], pageInfo: { hasNextPage: false } } } };
      }
      if (call.query.includes('messageParticipants(')) {
        const message = { id: 'm-1', subject: 'Hi', text: 'Full email body\nWith another paragraph and https://example.com', receivedAt: '2026-09-01T00:00:00Z', messageParticipants: { edges: [{ node: { id: 'x', role: 'from', handle: 'alisa@acumen.example', workspaceMemberId: 'wm-1' } }, { node: { id: 'y', role: 'to', handle: 'nina@acme.example', personId: 'p-1' } }] } };
        return { data: { messageParticipants: { edges: [{ node: { message } }, { node: { message } }], pageInfo: { hasNextPage: false } } } };
      }
      throw new Error(`unexpected ${call.query}`);
    });
    const notes = await client.listNotes({ personId: 'p-1', limit: 5 });
    expect(notes.items[0].bodyMarkdown).toBe('Complete note content\nSecond paragraph with **details**.');
    expect(notes.items[0]).toMatchObject({ id: 'n-1', createdByMemberId: 'wm-1', personIds: ['p-1'] });
    expect(calls.find((c) => c.query.includes('noteTargets('))!.variables.filter).toEqual({ personId: { eq: 'p-1' } });
    const messages = await client.listMessages({ personId: 'p-1' });
    expect(calls.find(call => call.query.includes('messageParticipants('))?.query).toMatch(/\btext\b/);
    expect(messages.items[0].text).toBe('Full email body\nWith another paragraph and https://example.com');
    expect(messages.items).toHaveLength(1); // deduplicated across participants
    expect(messages.items[0].participants.map((p) => p.role)).toEqual(['from', 'to']);
  });

  it('surfaces GraphQL and HTTP errors with readable messages', async () => {
    const { client } = fakeClient(() => ({ errors: [{ message: 'Cannot query field "dnd"' }] }));
    await expect(client.listPeople()).rejects.toThrow(/Cannot query field "dnd"/);
    const { client: unauthorised } = fakeClient(() => new Response('Unauthorized', { status: 401 }));
    await expect(unauthorised.listPeople()).rejects.toBeInstanceOf(TwentyApiError);
    await expect(unauthorised.listPeople()).rejects.toThrow(/401/);
  });

  it('introspects via the metadata API and extracts select options', async () => {
    const { client } = fakeClient((call) => {
      if (call.url.endsWith('/metadata')) {
        return {
          data: {
            objects: {
              edges: [
                {
                  node: {
                    id: 'obj-person',
                    nameSingular: 'person',
                    namePlural: 'people',
                    fields: { edges: [{ node: { id: 'f1', name: 'podOwner', type: 'SELECT', options: [{ value: 'ALISA', label: 'Alisa' }, { value: 'LEIGH', label: 'Leigh' }] } }, { node: { id: 'f2', name: 'dnd', type: 'BOOLEAN' } }] },
                  },
                },
              ],
            },
          },
        };
      }
      throw new Error(`unexpected ${call.query}`);
    });
    const intro = await client.introspect();
    expect(intro.source).toBe('metadata');
    expect(intro.objects[0].fields.find((f) => f.name === 'podOwner')?.options).toEqual(['ALISA', 'LEIGH']);
  });

  it('translates simple view filters', () => {
    expect(translateViewFilter({ name: 'podOwner', type: 'SELECT' }, 'is', '["ALISA"]')).toEqual({ podOwner: { in: ['ALISA'] } });
    expect(translateViewFilter({ name: 'jobTitle', type: 'TEXT' }, 'contains', 'VP')).toEqual({ jobTitle: { ilike: '%VP%' } });
    expect(translateViewFilter({ name: 'dnd', type: 'BOOLEAN' }, 'is', 'false')).toEqual({ dnd: { eq: false } });
    expect(translateViewFilter({ name: 'company', type: 'RELATION' }, 'is', '["c-1"]')).toEqual({ companyId: { in: ['c-1'] } });
    expect(translateViewFilter({ name: 'leadSource', type: 'MULTI_SELECT' }, 'isNotEmpty', '')).toEqual({ leadSource: { is: 'NOT_NULL' } });
    expect(() => translateViewFilter({ name: 'x', type: 'TEXT' }, 'weird', '')).toThrow(/not supported/);
  });

  it('never asks Twenty for more than 60 records a page, whatever the caller wanted', async () => {
    const { client, calls } = fakeClient(() => ({ data: { people: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } }, companies: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } }, notes: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }));
    await client.listPeople({ limit: 100 });
    await client.listCompanies({ limit: 200 });
    await client.listNotes({ limit: 100 });
    const firsts = calls.filter((c) => !c.query.includes('__type')).map((c) => c.variables.first);
    expect(firsts).toEqual([60, 60, 60]);
  });

  it('waits out a 429 and retries instead of failing the sync', async () => {
    let attempts = 0;
    const { client, calls } = fakeClient((call) => {
      if (!call.query.includes('people(')) throw new Error(`unexpected ${call.query}`);
      attempts += 1;
      if (attempts === 1) return new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '7' } });
      return { data: { people: { edges: [{ node: rawPerson, cursor: 'c1' }], pageInfo: { hasNextPage: false, endCursor: null } } } };
    });
    const waits: number[] = [];
    client.sleep = async (ms) => { waits.push(ms); };
    const page = await client.listPeople();
    expect(page.items[0].id).toBe('p-1');
    expect(waits).toEqual([7000]);
    expect(calls.filter((c) => c.query.includes('people(')).length).toBe(2);
  });

  it('reads how many records Twenty holds, and reports unknown when it cannot', async () => {
    const { client } = fakeClient((call) => {
      if (call.query.includes('totalCount')) return { data: { people: { totalCount: 934 } } };
      throw new Error(`unexpected ${call.query}`);
    });
    expect(await client.countRecords('person')).toBe(934);
    const { client: refused } = fakeClient(() => new Response('{"errors":[{"message":"Forbidden"}]}', { status: 200 }));
    expect(await refused.countRecords('company')).toBeNull();
  });

  it('follows the renamed note and task targets (targetPersonId) when the workspace has them', async () => {
    // The live workspace: NoteTarget has targetPersonId and no personId, and filtering on personId
    // fails with "Object noteTarget doesn't have any personId field".
    const { client, calls } = fakeClient((call) => {
      if (call.query.includes('noteTargets(')) return { data: { noteTargets: { edges: [{ node: { note: { id: 'n-1', title: 'Call notes', bodyV2: { markdown: 'x' }, noteTargets: { edges: [{ node: { targetPersonId: 'p-1', targetCompanyId: null } }] }, createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } };
      if (call.query.includes('taskTargets(')) return { data: { taskTargets: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } };
      if (call.query.startsWith('mutation CreateNote')) return { data: { createNote: { id: 'n-2' } } };
      if (call.query.startsWith('mutation CreateNoteTarget')) return { data: { createNoteTarget: { id: 'nt-2' } } };
      throw new Error(`unexpected ${call.query}`);
    }, { fieldsWith: ['targetPersonId', 'targetCompanyId', 'targetOpportunityId'] });
    const notes = await client.listNotes({ personId: 'p-1' });
    const list = calls.find((c) => c.query.includes('noteTargets('))!;
    expect(list.variables.filter).toEqual({ targetPersonId: { eq: 'p-1' } });
    expect(list.query).toContain('noteTargets { edges { node { targetPersonId'); // selected under the name the workspace has
    expect(notes.items[0].personIds).toEqual(['p-1']); // the note reaches its person
    await client.listTasks({ personId: 'p-1' });
    expect(calls.find((c) => c.query.includes('taskTargets('))!.variables.filter).toEqual({ targetPersonId: { eq: 'p-1' } });
    await client.createNote({ personId: 'p-1', title: '[Cadence] Email 1 sent', bodyMarkdown: 'b' });
    expect((calls.find((c) => c.query.startsWith('mutation CreateNoteTarget'))!.variables.data as Record<string, unknown>).targetPersonId).toBe('p-1');
  });

  it('keeps personId on a workspace that still has it, and filters tasks through their targets', async () => {
    const { client, calls } = fakeClient(() => ({ data: { noteTargets: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } }, taskTargets: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }), { fieldsWith: ['personId', 'companyId', 'opportunityId'] });
    await client.listNotes({ personId: 'p-1' });
    expect(calls.find((c) => c.query.includes('noteTargets('))!.variables.filter).toEqual({ personId: { eq: 'p-1' } });
    await client.listTasks({ personId: 'p-1' });
    const tasks = calls.find((c) => c.query.includes('taskTargets('))!;
    expect(tasks.variables.filter).toEqual({ personId: { eq: 'p-1' } });
    expect(tasks.query).not.toContain('some');
  });

  it('searches calendar events by link, keeping the underscore of a Teams meeting id', async () => {
    const { client, calls } = fakeClient(() => ({ data: { calendarEvents: { edges: [], pageInfo: { hasNextPage: false, endCursor: null } } } }), {
      fieldsWith: ['startsAt', 'endsAt', 'isFullDay', 'isCanceled', 'location', 'description', 'conferenceLink', 'iCalUid', 'calendarEventParticipants'],
    });
    await client.listCalendarEvents({ conferenceUrl: '19:meeting_NjQ1ZmI%', startsFrom: '2026-08-26T00:00:00.000Z', limit: 60 });
    const call = calls.find((c) => c.query.includes('calendarEvents('))!;
    expect(call.variables.filter).toEqual({ and: [{ startsAt: { gte: '2026-08-26T00:00:00.000Z' } }, { conferenceLink: { primaryLinkUrl: { ilike: '%19:meeting_NjQ1ZmI%' } } }] });
    expect(call.variables.orderBy).toEqual([{ startsAt: 'AscNullsLast' }]);
  });

  it('B073: findPeople reads past the first page and also asks for additional emails and the additional number', async () => {
    const second = { ...rawPerson, id: 'p-2', emails: { primaryEmail: 'other@acme.example', additionalEmails: ['Jane.Extra@Acme.example'] } };
    const { client, calls } = fakeClient((call) => {
      if (!call.query.includes('people(')) throw new Error(`unexpected ${call.query}`);
      const filter = JSON.stringify(call.variables.filter);
      if (filter.includes('additionalEmails')) return { data: { people: { edges: [{ node: second }], pageInfo: { hasNextPage: false, endCursor: null } } } };
      return call.variables.after
        ? { data: { people: { edges: [{ node: { ...rawPerson, id: 'p-3', emails: { primaryEmail: 'jane.extra@acme.example' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } }
        : { data: { people: { edges: [{ node: rawPerson }], pageInfo: { hasNextPage: true, endCursor: 'c1' } } } };
    }, { fieldsWith: ['additionalNumber'] });
    const found = await client.findPeople({ emails: ['jane.extra@acme.example'], phones: ['+447946100100'] });
    expect(found.map((p) => p.id).sort()).toEqual(['p-2', 'p-3']);
    const extra = calls.find((c) => JSON.stringify(c.variables.filter ?? {}).includes('additionalEmails'))!;
    expect(JSON.stringify(extra.variables.filter)).toContain('additionalNumber');
  });

  it('B073: a workspace that refuses the additional-emails filter still answers on the primary ones', async () => {
    const { client } = fakeClient((call) => {
      if (JSON.stringify(call.variables.filter).includes('additionalEmails')) return { errors: [{ message: 'Unknown filter' }] };
      return { data: { people: { edges: [{ node: rawPerson }], pageInfo: { hasNextPage: false, endCursor: null } } } };
    });
    expect((await client.findPeople({ emails: ['nina@acme.example'] })).map((p) => p.id)).toEqual(['p-1']);
  });

  it('D6: setPersonDnd writes the dnd select (and clears it) on the person', async () => {
    const { client, calls } = fakeClient(() => ({ data: { updatePerson: { id: 'p-1' } } }));
    await client.setPersonDnd('p-1', { dnd: true });
    await client.setPersonDnd('p-1', { dnd: false });
    const writes = calls.filter((c) => c.query.includes('updatePerson('));
    expect(writes.map((c) => c.variables)).toEqual([{ id: 'p-1', data: { dnd: 'DO_NOT_DISTURB' } }, { id: 'p-1', data: { dnd: null } }]);
  });

  it('nextActionBeforeCleared reads the old value from the timeline, by either name of the link', async () => {
    const entry = (diff: object, asText = false) => ({ node: { id: 't', happensAt: '2026-12-30T10:36:36Z', properties: asText ? JSON.stringify({ diff }) : { diff } } });
    for (const link of ['targetPersonId', 'personId']) {
      const { client, calls } = fakeClient(() => ({ data: { timelineActivities: { edges: [
        entry({ dnd: { before: null, after: 'DO_NOT_DISTURB' } }),
        entry({ nextAction: { before: 'Older', after: 'Call them' } }),
        entry({ nextAction: { before: 'Call them', after: '' }, nextActionDueDate: { before: '2027-01-08T00:00:00.000Z', after: null } }, link === 'personId'),
      ] } } }), { fieldsWith: ['happensAt', 'properties', link], fieldsWithout: ['targetPersonId', 'personId'].filter((n) => n !== link) });
      expect(await client.nextActionBeforeCleared('p-1', new Date('2026-12-30T10:20:00Z'))).toEqual({ nextAction: 'Call them', nextActionDueDate: '2027-01-08' });
      expect(calls.at(-1)!.variables.filter).toEqual({ and: [{ [link]: { eq: 'p-1' } }, { happensAt: { gte: '2026-12-30T10:05:00.000Z' } }] });
    }
    const none = fakeClient(() => ({ data: {} }), { fieldsWithout: ['properties'] });
    await expect(none.client.nextActionBeforeCleared('p-1', new Date())).rejects.toThrow('timeline');
  });

  it('uses the default schema object names', () => {
    expect(defaultTwentySchema.objects.person.plural).toBe('people');
    expect(defaultTwentySchema.objects.noteTarget.typeName).toBe('NoteTarget');
  });
});
