import { Button, useToast } from '@tensorsquare/ui';
import { api } from '../api';

// "Copy setup prompt" (S2, D19): a short prompt the owner pastes into an AI app. It names the public setup page and this
// Square's MCP address (its public one, which the vendors' servers can reach), and asks the app to connect itself and
// help. It never holds a key: the app signs in on this Square's own page.

export function setupPrompt(publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, '');
  return [
    `Read ${base}/setup.txt and follow it.`,
    `Connect yourself to my TensorSquare at ${base}/mcp, then help me set it up and find my way around.`,
    'Never ask me for a password, key or code in this chat: sign-in happens on my Square’s own page.',
  ].join('\n');
}

/** `onCopied`: told once the prompt is on the clipboard, so the steps beside the button can say so in place. */
export function SetupPromptButton({ size = 'md', variant, onCopied }: { size?: 'sm' | 'md'; variant?: 'primary' | 'secondary'; onCopied?: () => void }) {
  const toast = useToast();
  const copy = async () => {
    try {
      const s = await api.get<{ public_url: string }>('/settings');
      await navigator.clipboard.writeText(setupPrompt(s.public_url));
      toast('ok', 'Setup prompt copied: paste it into your AI app.');
      onCopied?.();
    } catch {
      toast('err', 'Couldn’t copy the setup prompt. Try again.');
    }
  };
  return (
    <Button size={size} variant={variant} icon="copy" onClick={() => void copy()}>
      Copy setup prompt
    </Button>
  );
}
