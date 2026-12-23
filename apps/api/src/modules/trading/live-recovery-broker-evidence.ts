import { ConflictException } from '@nestjs/common';

type AccountScope = {
  id: string;
  userId: string;
  logicalAccountKey: string | null;
  credentialGeneration: number;
  brokerId: string;
  providerBrokerIdentity: string | null;
  accountType: string;
  accountCurrency: string | null;
  status: string;
  deletedAt: Date | null;
  liveTradingEnabled: boolean;
};

type NativeRead = (
  connectionId: string,
  ownerId: string,
) => Promise<{ connection: AccountScope; positionCount: number; pendingOrderCount: number }>;

const MAX_RECONCILIATION_MS = 10_000;

function isEligible(scope: AccountScope): boolean {
  return Boolean(
    scope.id &&
    scope.userId &&
    scope.logicalAccountKey &&
    Number.isSafeInteger(scope.credentialGeneration) &&
    scope.credentialGeneration >= 0 &&
    scope.brokerId === 'pepperstone-ctrader' &&
    scope.providerBrokerIdentity === 'pepperstone' &&
    scope.accountType === 'LIVE' &&
    scope.accountCurrency === 'USD' &&
    scope.status === 'CONNECTED' &&
    scope.deletedAt === null &&
    scope.liveTradingEnabled === true,
  );
}

export async function verifyFlatLiveBrokerExposure(
  scope: AccountScope,
  read: NativeRead,
  clock: () => number = Date.now,
): Promise<{ verifiedAt: Date }> {
  if (!isEligible(scope))
    throw new ConflictException('Exact eligible LIVE broker account required');
  const started = clock();
  let observation: Awaited<ReturnType<NativeRead>>;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    observation = await Promise.race([
      read(scope.id, scope.userId),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Reconciliation timed out')),
          MAX_RECONCILIATION_MS,
        );
      }),
    ]);
  } catch {
    throw new ConflictException('Native LIVE exposure could not be confirmed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const verified = clock();
  const actual = observation?.connection;
  if (
    !Number.isFinite(started) ||
    !Number.isFinite(verified) ||
    verified < started ||
    verified - started > MAX_RECONCILIATION_MS ||
    !actual ||
    !isEligible(actual) ||
    actual.id !== scope.id ||
    actual.userId !== scope.userId ||
    actual.logicalAccountKey !== scope.logicalAccountKey ||
    actual.credentialGeneration !== scope.credentialGeneration ||
    observation.positionCount !== 0 ||
    observation.pendingOrderCount !== 0
  ) {
    throw new ConflictException('Exact LIVE account must have no positions or working orders');
  }
  return { verifiedAt: new Date(verified) };
}
