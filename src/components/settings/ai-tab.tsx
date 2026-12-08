import { aiState } from '@/lib/ai/connection';
import { getMeetingAnalyzer } from '@/lib/meetings/analysis';
import { ASSISTANT_NAME } from '@/lib/workspace';
import { Badge, Card, KeyValue, Notice } from '@/components/ui';
import { IconAssistant } from '@/components/icons';
import { AiSettingsForm, AiTestButton } from '@/components/settings/ai-form';

const where = (from: 'server' | 'settings') => <span className="text-[12px] text-ink-500">{from === 'server' ? 'on the server' : 'entered on this page'}</span>;

/**
 * Settings > Cadence AI (admins). The model Cadence AI uses (owner, 8 Dec 2026: an open-source model the
 * team provides, through any OpenAI-compatible server) and what it does. Importing contacts uses this
 * model; meeting analysis and the suggested approach still say what they did before, so connecting a
 * model for imports does not claim more than it does.
 */
export async function AiTab() {
  const state = await aiState();
  const analyzer = getMeetingAnalyzer();
  const analysis = analyzer.name !== 'local-stats';
  const connected = Boolean(state.url && state.model);
  const all = state.url?.from === 'server' && state.model?.from === 'server';
  return (
    <div className="space-y-3">
      <Notice>Cadence AI reads files of contacts people import into Cold outreach: spreadsheets, PDFs, Word files, pasted text, and photos or screenshots when a picture model is set. It works with any server that speaks the OpenAI chat API, such as vLLM, Ollama, LM Studio or llama.cpp running an open-source model, or a hosted one. Imported files go only to this server.</Notice>
      <Card title={<span className="flex items-center gap-2"><IconAssistant size={18} />{ASSISTANT_NAME}</span>}>
        <div className="p-4">
          <KeyValue items={[
            { k: 'Model server', v: state.url ? <span className="flex flex-wrap items-center gap-2"><code className="text-[12px]">{state.url.value}</code>{where(state.url.from)}</span> : <Badge>Not set</Badge> },
            { k: 'Model', v: state.model ? <span className="flex flex-wrap items-center gap-2"><code className="text-[12px]">{state.model.value}</code>{where(state.model.from)}</span> : <Badge>Not set</Badge> },
            { k: 'Picture model', v: state.pictureModel ? <span className="flex flex-wrap items-center gap-2"><code className="text-[12px]">{state.pictureModel.value}</code>{where(state.pictureModel.from)}</span> : <span className="text-[13px] text-ink-600">None: photos and screenshots are not read</span> },
            { k: 'API key', v: state.key ? <span className="flex flex-wrap items-center gap-2"><Badge>Set</Badge>{where(state.key.from)}</span> : <span className="text-[13px] text-ink-600">None (a server on your own network often needs none)</span> },
            { k: 'Importing contacts', v: <Badge tone={connected ? 'green' : 'gray'}>{connected ? 'Available' : 'Needs a model'}</Badge> },
            { k: 'Meeting analysis', v: <Badge tone={analysis ? 'green' : 'gray'}>{analysis ? 'Available' : 'Not yet'}</Badge> },
            { k: 'Suggested approach', v: <Badge tone={analysis ? 'green' : 'gray'}>{analysis ? 'Available' : 'Not yet'}</Badge> },
            { k: 'Talk time', v: <Badge tone="green">Local</Badge> },
          ]} />
          {connected ? <div className="mt-3"><AiTestButton /></div> : null}
        </div>
      </Card>
      <Card title="Connect a model">
        <div className="p-4">
          {all ? <p className="text-[12.5px] text-ink-600">The model server and model are set on the server, which wins over this page.</p> : <AiSettingsForm url={state.url?.from === 'settings' ? state.url.value : ''} model={state.model?.from === 'settings' ? state.model.value : ''} pictureModel={state.pictureModel?.from === 'settings' ? state.pictureModel.value : ''} keySaved={state.key?.from === 'settings'} />}
        </div>
      </Card>
    </div>
  );
}
