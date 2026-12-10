import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles } from 'lucide-react';
import { useAgentTemplates, useCreateAgent } from '@/api/hooks';
import { useAssistantPanel } from '@/components/chat/panel-context';
import { Page, PageHeader } from '@/components/shell/PageHeader';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';

// Owner: features/agents. Two ways in: describe it in a sentence (assistant builds a plan card), or start from a template.
export default function AgentNewPage() {
  const templates = useAgentTemplates();
  const create = useCreateAgent();
  const nav = useNavigate();
  const { ask } = useAssistantPanel();
  const [text, setText] = useState('');
  return (
    <Page className="max-w-3xl">
      <PageHeader title="Add an agent" description="Say what you want done, or start from a template." />
      <Card className="mb-6 p-4">
        <label htmlFor="agent-sentence" className="text-sm font-medium">Describe the job</label>
        <Textarea id="agent-sentence" className="mt-2" value={text} onChange={(e) => setText(e.target.value)} placeholder="Reach out to my leads: first a voice call, then a WhatsApp message, then an email, repeat every 2 days until they agree to a meeting or opt out" />
        <p className="mt-2 text-xs text-muted-foreground">Tip: After looking up business details in People, steps can also use {'{city}'}, {'{industry}'}, and {'{business_summary}'}.</p>
        <Button className="mt-3" disabled={!text.trim()} onClick={() => ask(text)}><Sparkles /> Plan it with Nimbus</Button>
      </Card>
      <h2 className="mb-2 text-sm font-semibold">Or start from a template</h2>
      <div className="grid gap-3 sm:grid-cols-3">
        {templates.isLoading ? [0, 1, 2].map((i) => <Skeleton key={i} className="h-32" />) : templates.data?.map((t) => (
          <Card key={t.id} className="flex flex-col p-4"><h3 className="text-[15px] font-semibold">{t.name}</h3><p className="mt-1 flex-1 text-[13px] text-muted-foreground">{t.description}</p>
            <Button className="mt-3" variant="outline" disabled={create.isPending} onClick={() => create.mutate({ name: t.name, template: t.id }, { onSuccess: (a) => nav(`/agents/${a.id}`) })}>Use this template</Button></Card>
        ))}
      </div>
    </Page>
  );
}
