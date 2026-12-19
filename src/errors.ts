/**
 * Error classes shared by transports, delivery and export. Applications map
 * them to their own user-facing states.
 */
export type ArtifactsErrorClass =
  | "repository-capacity"
  | "account-capacity"
  | "destination-conflict"
  | "credential-expired"
  | "transient"
  | "integrity"
  | "invalid-input"
  | "disabled";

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
