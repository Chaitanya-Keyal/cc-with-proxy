import type { Register } from 'claude-code'

// /fast-gpt switches Fast mode (OpenAI's priority tier) on or off for this session in ccp-router.
// It runs here, not through the model: the answer is shown to you and goes in no request.
export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'fast-gpt',
      description: 'Turn Fast mode (OpenAI priority tier) on or off for this session',
    })
    return next(e)
  })

  on('command.run', { command: 'fast-gpt' }, async $ => {
    const id = await $.session.id()
    let text: string
    try {
      const r = await $.process.run(['ccp-router', 'fast', id])
      text = (r.exitCode === 0 ? r.stdout : r.stderr).trim() || 'ccp-router gave no answer'
    } catch (err) {
      text = `couldn't run ccp-router: ${String(err)}`
    }
    return { text, isTextDisplayOnly: true }
  })
}
