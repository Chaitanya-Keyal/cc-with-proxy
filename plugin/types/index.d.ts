// ccp's values in the session's state ($.state), for `claude plugin validate` and the editor.
declare module 'claude-code' {
  interface PluginState {
    ccp: {
      /** The last model response's speed, drawn on the status line when show_speed is on. */
      speed: string
      /** This turn's subagents on other models: each model's last response speed. */
      agents: string[]
    }
  }
}
export type {}
