import { parseAgentQuery } from './agent-query';

describe('parseAgentQuery', () => {
  function params(values: Record<string, string>): { get(name: string): string | null } {
    return { get: (name) => values[name] ?? null };
  }

  it('reads generate, seed, and parking flags', () => {
    expect(parseAgentQuery(params({ generate: '1', seed: '90', parking: '4' }))).toEqual({
      generate: true,
      seed: 90,
      parking: 4,
      scene: null,
    });
    expect(parseAgentQuery(params({ scene: 'eval' })).scene).toBe('eval');
  });

  it('treats true/yes as generate and ignores junk', () => {
    expect(parseAgentQuery(params({ generate: 'yes', seed: '0', parking: '-1' }))).toEqual({
      generate: true,
      seed: null,
      parking: null,
      scene: null,
    });
    expect(parseAgentQuery(params({ parking: '1.5' })).parking).toBeNull();
    expect(parseAgentQuery(params({ generate: 'false' })).generate).toBeFalse();
  });
});
