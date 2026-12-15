// ccp's values in the session's state ($.state), for `claude plugin validate` and the editor.
declare module 'claude-code' {
  interface PluginState {
    ccp: {
      /** The last model response's speed, drawn on the status line when show_speed is on. */
      speed: string
    }
  }
}
export type {}
