export type PhoneLinkWatcherState =
  | 'disabled'
  | 'starting'
  | 'watching'
  | 'ringing'
  | 'answering'
  | 'in_call'
  | 'unavailable'
  | 'error';

export interface PhoneLinkStatus {
  state: PhoneLinkWatcherState;
  detail: string;
  incomingCaller: string;
  activeCallMode: string;
  autoAnswerEnabled: boolean;
  autoAnswerDelaySeconds: number;
}

/**
 * Clean contract between CallManager and external call triggers
 * (e.g. Phase 3 Windows Phone Link UIA3 controller).
 */
export interface ExternalCallTriggerHooks {
  /**
   * Called when CallManager terminates a call (manual UI hangup, max-duration watchdog,
   * or unexpected agy session crash) so an active Phone Link call can also be hung up.
   */
  onRequestExternalHangup?: () => Promise<void> | void;

  /**
   * Called when CallManager transitions between OFF / ARMED / IN_CALL / SUMMARIZING.
   */
  onSystemStateChanged?: (state: 'OFF' | 'ARMED' | 'IN_CALL' | 'SUMMARIZING') => void;

  /**
   * Called when configuration updates (e.g. phoneLinkEnabled or autoAnswerDelaySeconds changed).
   */
  onConfigUpdated?: (cfg: { phoneLinkEnabled: boolean; autoAnswerDelaySeconds: number }) => void;

  /**
   * Returns current external trigger status for Web Console telemetry.
   */
  getExternalStatus?: () => PhoneLinkStatus;
}
