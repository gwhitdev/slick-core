/** Raised when a domain invariant is violated. */
export class DomainError extends Error {
  override name = "DomainError";
}
