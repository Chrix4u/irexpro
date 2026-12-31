import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('API request-body limit wiring', () => {
  const source = readFileSync(resolve(__dirname, '..', 'main.ts'), 'utf8');
  const managed = readFileSync(resolve(__dirname, '../managed-worker.ts'), 'utf8');
  const shared = readFileSync(resolve(__dirname, 'configure-api-application.ts'), 'utf8');

  it('keeps raw-body support while explicitly bounding parsed request bodies', () => {
    expect(source).toContain('rawBody: true');
    expect(shared).toContain("app.useBodyParser('json', { limit: '100kb' });");
    expect(shared).toContain("app.useBodyParser('urlencoded', { limit: '100kb' });");
  });

  it('registers the body limit before the public listener opens', () => {
    const jsonLimit = shared.indexOf("app.useBodyParser('json', { limit: '100kb' });");
    const urlencodedLimit = shared.indexOf("app.useBodyParser('urlencoded', { limit: '100kb' });");
    const listen = source.indexOf('await app.listen(port, host);');

    expect(jsonLimit).toBeGreaterThan(-1);
    expect(urlencodedLimit).toBeGreaterThan(jsonLimit);
    expect(source.indexOf('= configureApiApplication(app)')).toBeLessThan(listen);
    expect(managed.indexOf('configureApiApplication(app,')).toBeLessThan(
      managed.indexOf('await app.init()'),
    );
    expect(managed).toContain('rawBody: true');
  });
});
