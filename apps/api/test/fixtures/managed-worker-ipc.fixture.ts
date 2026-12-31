// Disposable private IPC test; no database, provider, or production configuration.
import { ManagedWorkerControl } from '../../src/modules/execution/runtime-handover/managed-worker-control';
const [instanceId, sourceSha] = process.argv.slice(2);
let retired = false;
const control = new ManagedWorkerControl(
  { instanceId, sourceSha },
  {
    startReadReady: async () => {},
    readExposureProof: async () => ({
      digest: 'a'.repeat(64),
      positionCount: 1,
      credentialGeneration: 0,
      observedAt: new Date(),
    }),
    readOwnedExposure: async () => ({
      digest: 'a'.repeat(64),
      positionCount: 1,
      credentialGeneration: 0,
      observedAt: new Date(),
    }),
    startPaperStreams: async () => {},
    stopPaperStreams: async () => {},
    retireAndStop: async () => {
      retired = true;
    },
  },
  { startOwned: async () => {}, transferTo: async () => 2 },
  async () => {
    if (!retired) throw Error('fixture close before retirement');
  },
);
process.on('message', (message) => {
  void control.handle(message).then((reply) => {
    process.send?.(reply, (error) => {
      if (!error && reply.ok && reply.result.retired === true) process.disconnect?.();
    });
  });
});
void control.start().then(() => process.send?.({ event: 'READ_READY', instanceId, sourceSha }));
