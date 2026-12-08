'use client';

import { ActionButton, ActionForm } from '@/components/action-form';
import { Field } from '@/components/ui';
import { saveAiSettingsAction, testAiAction } from '@/lib/actions/ai-settings';

/**
 * Settings > Cadence AI, the connection (owner, 8 Dec 2026). The key field starts empty and the key is
 * never sent back to the browser; leaving it empty keeps the saved one. Save asks the model first.
 */
export function AiSettingsForm({ url, model, pictureModel, keySaved }: { url: string; model: string; pictureModel: string; keySaved: boolean }) {
  return <div className="space-y-3">
    <ActionForm action={saveAiSettingsAction} className="space-y-4">
      <Field label="Model server address" hint="Where the server answers OpenAI-style requests, usually ending in /v1: https://models.example.com/v1, or http://ollama:11434/v1 and http://10.0.0.5:8000/v1 for a server on your own network.">
        <input name="url" defaultValue={url} autoComplete="off" placeholder="https://" className="!w-96" />
      </Field>
      <Field label="Model" hint="The model's name as the server lists it. An instruction-tuned model of about 30 billion parameters or more reads messy files best (Qwen 2.5 32B Instruct, Llama 3.3 70B Instruct, Mistral Small 3).">
        <input name="model" defaultValue={model} autoComplete="off" placeholder="qwen2.5:32b-instruct" className="!w-96" />
      </Field>
      <Field label="Picture model (optional)" hint="A model that reads images, for business cards, photos and screenshots (Qwen 2.5 VL, Llama 3.2 Vision, Gemma 3). It can be the same model if it reads images. Blank: pictures are not read.">
        <input name="pictureModel" defaultValue={pictureModel} autoComplete="off" placeholder="qwen2.5vl:32b" className="!w-96" />
      </Field>
      <Field label={keySaved ? 'Replace the API key' : 'API key (if the server needs one)'} hint={keySaved ? 'Leave this empty to keep the saved key.' : 'A server on your own network often needs none.'}>
        <input type="password" name="key" autoComplete="off" className="!w-96" />
      </Field>
      {keySaved ? <label className="flex items-center gap-2 text-[13px] text-ink-700"><input type="checkbox" name="clearKey" value="1" />Remove the saved key</label> : null}
      <button type="submit" className="btn-primary">Save and test</button>
    </ActionForm>
    {url || model ? <ActionForm action={saveAiSettingsAction} confirm={{ title: 'Disconnect Cadence AI?', effects: ['Importing contacts waits until a model is connected again.', 'Contacts already imported stay.'], confirmLabel: 'Disconnect' }}><input type="hidden" name="remove" value="1" /><button type="submit" className="btn-ghost btn-sm">Disconnect</button></ActionForm> : null}
  </div>;
}

export function AiTestButton() {
  return <ActionButton action={testAiAction} payload={{}} className="btn-secondary btn-sm">Test the connection</ActionButton>;
}
