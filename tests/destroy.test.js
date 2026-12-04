import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Server } from 'socket.io'
import { createClient as createRedisClient } from 'redis'
import { createMemoryStorage } from '../src/storage/memory.js'
import { promiseWithResolvers } from '../src/y-socket-io/utils.js'

process.env.Y_WORKER_DISABLED = 'true'
// The heartbeat fires every half interval.
process.env.Y_SOCKET_IO_SERVER_PERSIST_LEADER_HEARTBEAT_INTERVAL = '40'
const { registerYSocketIOServer } = await import('../src/socketio.js')
const { YSocketIO } = await import('../src/y-socket-io/y-socket-io.js')
const { Api } = await import('../src/api.js')
const { Subscriber } = await import('../src/subscriber.js')

const redisUrl = process.env.YSR_TEST_REDIS || 'redis://127.0.0.1:36379'

/** @typedef {Awaited<ReturnType<typeof registerYSocketIOServer>>} YSocketIOServer */

/** @type {YSocketIOServer[]} */
const servers = []

afterEach(async () => {
  // Also destroy the app directly so a failing run does not leave timers
  // that keep the test process alive.
  for (const server of servers.splice(0)) {
    await server.destroy()
    await server.app.destroy()
  }
})

async function createServer () {
  const server = await registerYSocketIOServer(new Server(), createMemoryStorage(), {
    redisUrl,
    redisPrefix: `destroy-${randomUUID()}`,
    authenticate: () => ({ userid: 'test' }),
    enableAwareness: true
  })
  servers.push(server)
  return server
}

/** @param {() => Promise<void>} run */
async function captureConsoleErrors (run) {
  const originalError = console.error
  /** @type {unknown[]} */
  const errors = []
  console.error = error => errors.push(error)
  try {
    await run()
  } finally {
    console.error = originalError
  }
  return errors
}

test('destroying the server stops the persist-leader heartbeat', async () => {
  const server = await createServer()
  const app = server.app
  const room = 'heartbeat'
  Reflect.get(app, 'namespaceMap').set(room, Reflect.get(app, 'io').of(`/yjs|${room}`))
  assert.equal(await app.tryAcquirePersistentLeader(room), true)
  const redis = server.client.redis
  const evalCommand = redis.eval.bind(redis)
  let renewals = 0
  redis.eval = (...args) => {
    renewals++
    return evalCommand(...args)
  }
  await delay(100)
  assert.ok(renewals > 0, 'heartbeat renews the lease while running')

  await server.destroy()
  renewals = 0
  await delay(100)
  assert.equal(renewals, 0, 'lease renewals after destroy')
})

/**
 * @param {YSocketIOServer} server
 * @param {number} deferredCall the eval call to hold until released
 */
function holdEval (server, deferredCall) {
  const redis = server.client.redis
  const evalCommand = redis.eval.bind(redis)
  /** @type {ReturnType<typeof promiseWithResolvers<any>>} */
  const held = promiseWithResolvers()
  const calls = { count: 0, held }
  redis.eval = (...args) => {
    calls.count++
    return calls.count === deferredCall ? held.promise : evalCommand(...args)
  }
  return calls
}

test('a heartbeat that is renewing leases during destroy renews no more', async () => {
  const server = await createServer()
  const app = server.app
  for (const room of ['renew-a', 'renew-b']) {
    Reflect.get(app, 'namespaceMap').set(room, Reflect.get(app, 'io').of(`/yjs|${room}`))
    assert.equal(await app.tryAcquirePersistentLeader(room), true)
  }
  const calls = holdEval(server, 1)
  // Wait for the heartbeat to start renewing the first lease.
  while (calls.count === 0) await delay(5)

  await server.destroy()
  calls.held.resolve(1)
  await delay(50)
  assert.equal(calls.count, 1, 'lease commands after destroy')
})

test('a leader acquisition that completes after destroy neither keeps nor releases the lease', async () => {
  const server = await createServer()
  const app = server.app
  const calls = holdEval(server, 1)
  const acquisition = app.tryAcquirePersistentLeader('late-acquisition')

  await server.destroy()
  calls.held.resolve('late-token')
  assert.equal(await acquisition, false)
  assert.equal(calls.count, 1, 'lease commands after destroy')
  assert.equal(Reflect.get(app, 'persistentLeaderOf').size, 0)
})

test('a persist that finishes after destroy does not trim the stream', async () => {
  const server = await createServer()
  const app = server.app
  const room = 'late-persist'
  Reflect.get(app, 'namespaceMap').set(room, Reflect.get(app, 'io').of(`/yjs|${room}`))
  Reflect.get(app, 'namespaceDocMap').set(room, await server.client.getDoc(room, 'index'))
  /** @type {ReturnType<typeof promiseWithResolvers<void>>} */
  const save = promiseWithResolvers()
  /** @type {ReturnType<typeof promiseWithResolvers<void>>} */
  const saving = promiseWithResolvers()
  server.client.store.persistDoc = async () => {
    saving.resolve(undefined)
    await save.promise
  }
  let trims = 0
  server.client.trimRoomStream = async () => { trims++ }
  const persisting = app.persistNamespace(room)
  await saving.promise

  await server.destroy()
  save.resolve(undefined)
  await persisting
  assert.equal(trims, 0, 'stream trims after destroy')
})

test('destroy during initialize waits for the new clients to close', async () => {
  /** @type {string[]} */
  const closed = []
  const apiDestroy = Api.prototype.destroy
  const subscriberDestroy = Subscriber.prototype.destroy
  Api.prototype.destroy = function () {
    closed.push('api')
    return apiDestroy.call(this)
  }
  Subscriber.prototype.destroy = function () {
    closed.push('subscriber')
    return subscriberDestroy.call(this)
  }
  try {
    const app = new YSocketIO(new Server(), { authenticate: () => ({ userid: 'test' }) })
    const initializing = app.initialize(createMemoryStorage(), { redisUrl, redisPrefix: `destroy-${randomUUID()}` })
    initializing.catch(() => {})
    await app.destroy()
    assert.deepEqual(closed.sort(), ['api', 'subscriber'])
    await assert.rejects(initializing, /destroyed during initialization/)
    assert.equal(Reflect.get(app, 'client'), null)
    assert.equal(Reflect.get(app, 'subscriber'), null)
  } finally {
    Api.prototype.destroy = apiDestroy
    Subscriber.prototype.destroy = subscriberDestroy
  }
})

test('a failed initialization closes the client that did open', async () => {
  // Fail the first Redis connection, which belongs to the command client.
  const redisClientPrototype = (() => {
    let proto = Object.getPrototypeOf(createRedisClient())
    while (!Object.prototype.hasOwnProperty.call(proto, 'connect')) proto = Object.getPrototypeOf(proto)
    return proto
  })()
  const connect = redisClientPrototype.connect
  let connects = 0
  redisClientPrototype.connect = function () {
    return connects++ === 0 ? Promise.reject(new Error('connect failed')) : connect.call(this)
  }
  /** @type {string[]} */
  const closed = []
  const subscriberDestroy = Subscriber.prototype.destroy
  Subscriber.prototype.destroy = function () {
    closed.push('subscriber')
    return subscriberDestroy.call(this)
  }
  try {
    const app = new YSocketIO(new Server(), { authenticate: () => ({ userid: 'test' }) })
    await assert.rejects(
      app.initialize(createMemoryStorage(), { redisUrl, redisPrefix: `destroy-${randomUUID()}` }),
      /connect failed/
    )
    assert.deepEqual(closed, ['subscriber'])
    await app.destroy()
  } finally {
    redisClientPrototype.connect = connect
    Subscriber.prototype.destroy = subscriberDestroy
  }
})

test('destroy waits for an in-flight subscriber poll and then stops polling', async () => {
  const server = await createServer()
  const client = server.subscriber.client
  /** @type {ReturnType<typeof promiseWithResolvers<[]>>} */
  const held = promiseWithResolvers()
  /** @type {ReturnType<typeof promiseWithResolvers<void>>} */
  const polling = promiseWithResolvers()
  let polls = 0
  client.getMessages = () => {
    polls++
    polling.resolve(undefined)
    return held.promise
  }
  await polling.promise

  let destroyed = false
  const errors = await captureConsoleErrors(async () => {
    const destroying = server.destroy().then(() => { destroyed = true })
    await delay(20)
    assert.equal(destroyed, false, 'destroy resolved while a poll was in flight')
    held.resolve([])
    await destroying
    await delay(100)
  })
  assert.equal(polls, 1, 'subscriber polls after destroy')
  assert.deepEqual(errors, [])
})

test('destroy does not wait for a blocking subscriber read to time out', async () => {
  const server = await createServer()
  // A subscribed stream turns each poll into a blocking XREAD (BLOCK 1000).
  const redis = server.subscriber.client.redis
  const xRead = redis.xRead.bind(redis)
  /** @type {ReturnType<typeof promiseWithResolvers<{ read: Promise<unknown> }>>} */
  const reading = promiseWithResolvers()
  redis.xRead = (...args) => {
    const read = xRead(...args)
    reading.resolve({ read })
    return read
  }
  server.subscriber.subscribe(`${server.client.prefix}:room:blocking:index`, () => {})
  const { read } = await reading.promise
  const started = performance.now()
  const errors = await captureConsoleErrors(() => server.destroy())
  assert.ok(performance.now() - started < 500, 'destroy waited for the blocking read')
  await assert.rejects(read)
  assert.deepEqual(errors, [])
})

test('destroy releases cached docs and ignores later namespace cleanup', async () => {
  const server = await createServer()
  const app = server.app
  const room = 'cached-doc'
  const stream = `${server.client.prefix}:room:${room}:index`
  const doc = await server.client.getDoc(room, 'index')
  Reflect.get(app, 'namespaceDocMap').set(room, doc)
  let docDestroyed = false
  doc.ydoc.on('destroy', () => { docDestroyed = true })

  await server.destroy()
  app.cleanupNamespace(room, stream, 30000)

  assert.equal(docDestroyed, true, 'cached Y.Doc destroyed')
  assert.equal(Reflect.get(app, 'namespaceDocMap').size, 0)
  assert.equal(Reflect.get(app, 'awaitingCleanupNamespace').size, 0, 'cleanup timers after destroy')
})

test('a sync-step-1 that loads its doc during destroy neither answers nor keeps the doc', async () => {
  const server = await createServer()
  const app = server.app
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  Reflect.get(app, 'initSyncListeners')({
    nsp: { name: '/yjs|sync-during-destroy' },
    on: (/** @type {string} */ event, /** @type {Function} */ handler) => handlers.set(event, handler)
  })
  const syncStep1 = handlers.get('sync-step-1')
  assert.ok(syncStep1)

  const realClient = server.client
  const loaded = await realClient.getDoc('sync-during-destroy', 'index')
  let docDestroyed = false
  loaded.ydoc.on('destroy', () => { docDestroyed = true })
  /** @type {ReturnType<typeof promiseWithResolvers<typeof loaded>>} */
  const pendingDoc = promiseWithResolvers()
  // Hand the handler a doc load that settles only after destroy.
  Reflect.set(app, 'client', { getDoc: () => pendingDoc.promise, destroy: () => realClient.destroy() })

  let answered = false
  const handled = syncStep1(new Uint8Array([0]), () => { answered = true })
  await server.destroy()
  pendingDoc.resolve(loaded)
  await handled

  assert.equal(answered, false, 'sync-step-2 sent after destroy')
  assert.equal(docDestroyed, true, 'doc loaded after destroy is destroyed')
  assert.equal(Reflect.get(app, 'namespaceDocMap').size, 0)
})

test('a doc load that fails because destroy closed Redis is not an unhandled rejection', async () => {
  const server = await createServer()
  const app = server.app
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  Reflect.get(app, 'initSyncListeners')({
    nsp: { name: '/yjs|sync-fails-after-destroy' },
    on: (/** @type {string} */ event, /** @type {Function} */ handler) => handlers.set(event, handler)
  })
  const syncStep1 = handlers.get('sync-step-1')
  assert.ok(syncStep1)
  const realClient = server.client
  /** @type {ReturnType<typeof promiseWithResolvers<never>>} */
  const pendingDoc = promiseWithResolvers()
  Reflect.set(app, 'client', { getDoc: () => pendingDoc.promise, destroy: () => realClient.destroy() })

  const handled = syncStep1(new Uint8Array([0]), () => {})
  await server.destroy()
  pendingDoc.reject(new Error('The client is closed'))

  await assert.doesNotReject(handled)
})

test('a cached doc replaced by a concurrent load is destroyed', async () => {
  const server = await createServer()
  const app = server.app
  /** @type {Map<string, Function>} */
  const handlers = new Map()
  Reflect.get(app, 'initSyncListeners')({
    nsp: { name: '/yjs|replaced-doc' },
    on: (/** @type {string} */ event, /** @type {Function} */ handler) => handlers.set(event, handler)
  })
  const syncStep1 = handlers.get('sync-step-1')
  assert.ok(syncStep1)
  const realClient = server.client
  const docs = [await realClient.getDoc('replaced-doc', 'index'), await realClient.getDoc('replaced-doc', 'index')]
  const destroyed = docs.map(() => false)
  docs.forEach((doc, i) => doc.ydoc.on('destroy', () => { destroyed[i] = true }))
  let loads = 0
  Reflect.set(app, 'client', { getDoc: async () => docs[loads++], destroy: () => realClient.destroy() })

  // Two cache misses for the same namespace load separate docs.
  await Promise.all([syncStep1(new Uint8Array([0]), () => {}), syncStep1(new Uint8Array([0]), () => {})])
  assert.deepEqual(destroyed, [true, false], 'replaced doc destroyed')
  await server.destroy()
  assert.deepEqual(destroyed, [true, true])
})
