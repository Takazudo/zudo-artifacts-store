/**
 * Error classes shared by commits, transports and export. Applications map
 * them to their own user-facing states.
 */
export type ArtifactsErrorClass =
  | "repository-capacity"
  | "account-capacity"
  | "credential-expired"
  | "transient"
  | "integrity"
  | "invalid-input";

export class ArtifactsStoreError extends Error {
  readonly errorClass: ArtifactsErrorClass;
  readonly retryable: boolean;

  constructor(errorClass: ArtifactsErrorClass, message: string = errorClass) {
    super(message);
    this.name = "ArtifactsStoreError";
    this.errorClass = errorClass;
    this.retryable = errorClass === "transient" || errorClass === "credential-expired";
  }
}
