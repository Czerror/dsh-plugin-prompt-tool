type Next<Value> = () => Value
type Transform<Value> = (result: Value) => Value
type Decision<Value> = { stop: Value } | { after: Transform<Value> } | undefined

export function intercept<Payload extends unknown[], Value>(decide: (...input: Payload) => Decision<Value>) {
  const handle = (...args: [...Payload, Next<Value>]) => {
    const next = args.at(-1) as Next<Value>
    const decision = decide(...args.slice(0, -1) as Payload)
    if (!decision) return next()
    if ('stop' in decision) return decision.stop
    return decision.after(next())
  }
  return Object.assign(handle, { decide })
}

export function interceptAsync<Payload extends unknown[], Value>(
  decide: (...input: Payload) => Decision<Value | Promise<Value>>,
) {
  const handle = intercept(decide)
  return Object.assign(async (...args: [...Payload, Next<Value | Promise<Value>>]) => handle(...args), { decide })
}
