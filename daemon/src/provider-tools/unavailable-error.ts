/**
 * A host failure whose message is written for the caller (what is wrong and
 * how to fix it). The handler passes its message through; every other error
 * stays behind the generic answer, since its text may name local details.
 */
export class ProviderToolUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderToolUnavailableError";
  }
}
