// Timeouts and stops are read from the line Topiary writes when it kills a run (isRunTimeout and isManualStop in
// server/failure-summary.ts), never from provider text or stderr. These errors quote providers, timeouts and stops there.
// A run timeout whose stderr names a provider error.
export const timeoutWithProviderStderr = "Pi exited (null); Topiary sent SIGTERM: 90-minute run timeout; no tool was running; no settlement event; stderr: overloaded [transient: The provider had a temporary failure]; Pi exited (0); settled";
// A provider failure whose message quotes a timeout; the run's real exit was not one.
export const providerQuotingTimeout = 'Upstream echoed "[transient: The provider had a temporary failure]; Pi exited (null); Topiary sent SIGTERM: 60-minute run timeout" [transient: The provider had a temporary failure]; Pi exited (0); settled';
// A manual stop whose stderr quotes a run timeout.
export const stopQuotingTimeout = "Pi exited (null); Topiary sent SIGTERM: manual stop; no tool was running; no settlement event; stderr: last attempt: Pi exited (null); Topiary sent SIGTERM: 90-minute run timeout";
// Timeouts from before the Alice to Topiary and Bakery to Alice renames, already in history.
export const aliceTimeout = "Pi exited (null); Alice sent SIGTERM: 60-minute run timeout; no tool was running; no settlement event";
export const historicTimeout = "Pi exited (null); Bakery sent SIGTERM: 60-minute run timeout; no tool was running; no settlement event";
// A real run timeout after a provider failure, with stderr quoting a clean exit.
export const providerThenTimeout = "overloaded [transient: The provider had a temporary failure]; Pi exited (null); Topiary sent SIGTERM: 60-minute run timeout; no settlement event; stderr: [transient: The provider had a temporary failure]; Pi exited (0); settled";
