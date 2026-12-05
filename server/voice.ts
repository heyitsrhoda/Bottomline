// The plug point for the voice layer. Nothing here makes a phone call: the voice service (built separately)
// either registers a provider below, or starts a conversation itself with channel "call" (see README → Voice).
export interface VoiceProvider {
  name: string;
  /**
   * Dial `to` and run the conversation over the conversation API at `apiBase`
   * (GET /api/conversations/{id}, POST .../messages, POST .../actions) with the x-agent-secret header.
   */
  placeCall(p: { conversationId: string; invoiceId: string; to: string; apiBase: string }): Promise<{ providerCallId?: string }>;
}

let provider: VoiceProvider | null = null;
export const registerVoiceProvider = (p: VoiceProvider) => { provider = p; };
export const voiceProvider = () => provider;
