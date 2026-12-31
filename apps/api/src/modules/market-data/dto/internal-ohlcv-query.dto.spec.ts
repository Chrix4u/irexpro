import { ValidationPipe } from '@nestjs/common';
import { InternalOhlcvQueryDto } from './internal-ohlcv-query.dto';

describe('InternalOhlcvQueryDto HTTP simulation flag', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    transformOptions: { enableImplicitConversion: true },
  });
  const base = {
    userId: '00000000-0000-4000-8000-000000000001',
    brokerConnectionId: '00000000-0000-4000-8000-000000000002',
    instrument: 'EURUSD',
    timeframe: 'M5',
    limit: '10',
  };
  const parse = (value: object) =>
    pipe.transform({ ...base, ...value }, { type: 'query', metatype: InternalOhlcvQueryDto });
  it('keeps explicit false read-only even with implicit conversion', async () => {
    expect((await parse({ advanceSimulation: 'false' })).advanceSimulation).toBe(false);
    expect((await parse({ advanceSimulation: false })).advanceSimulation).toBe(false);
    expect((await parse({})).advanceSimulation).toBeUndefined();
  });
  it('advances only for exact true', async () => {
    expect((await parse({ advanceSimulation: 'true' })).advanceSimulation).toBe(true);
    expect((await parse({ advanceSimulation: true })).advanceSimulation).toBe(true);
    await expect(parse({ advanceSimulation: 'invalid' })).rejects.toThrow();
    await expect(parse({ advanceSimulation: ['true', 'false'] })).rejects.toThrow();
  });
});
