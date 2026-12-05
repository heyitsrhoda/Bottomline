// The plug point for the voice layer. Nothing here makes a phone call: the voice service (built separately)
// either registers a provider below, or drives a call itself over HTTP (see README → Voice).
export interface VoiceProvider {
  name: string;
  /**
   * Dial `to` and run the conversation. For every thing the client says, the provider (or the AI agent behind it)
   * uses the call API: POST {apiBase}/api/calls/{callId}/... with the x-agent-secret header. It must speak `greeting` first,
   * or `voicemail` if a machine answers, and finish with POST .../end.
   */
  placeCall(p: { callId: string; to: string; greeting: string; voicemail: string; apiBase: string }): Promise<{ providerCallId?: string }>;
}

let provider: VoiceProvider | null = null;
export const registerVoiceProvider = (p: VoiceProvider) => { provider = p; };
export const voiceProvider = () => provider;
