export {
  captureError,
  type ErrorContext,
  setTelemetryContextProvider,
  trackEvent,
} from './capture';
export { resetTelemetryConfig, telemetryConfig } from './config';
export {
  flushErrorTelemetry,
  type InstallOptions,
  installErrorTelemetry,
  scrubConsoleArgs,
} from './install';
export {
  forgetSecret,
  forgetSecrets,
  hasRegisteredSecrets,
  isSafeProperty,
  registerSecret,
  registerSecretsIn,
  scrubMeta,
  scrubSecrets,
  scrubTokens,
} from './redact';
export {
  isErrorReported,
  markErrorReported,
  warnLocal,
  warnUnlessReported,
  withoutReporting,
} from './reported';
