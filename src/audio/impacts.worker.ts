import { synthBank } from './impacts';

/**
 * Synthesizes the impact one-shots off the main thread (src/audio/impacts.ts): same code and
 * seeds, so the same samples. Receives the context's sample rate, answers with the bank once.
 */
const scope = self as unknown as Worker;
scope.onmessage = (e: MessageEvent<number>) => {
  const bank = synthBank(e.data);
  scope.postMessage(bank, bank.flat().map((data) => data.buffer));
};
