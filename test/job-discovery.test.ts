import { expect, it, vi } from 'vitest';
import { jobToken, JobTokenError } from '../src/job-token';

const control = 'scoped-service-identity';
const manifest = { requiresSecurity: [control] };
const token = 'a'.repeat(43);
const tenant = {
  id: 'tenant', cmsUrl: 'https://cms.test', ref: 'test', secret: 'test', signKey: 'test', vars: { JOB: token },
};

it('checks the current authenticated security offer before releasing a service token', async () => {
  const offer = (version: number, capabilities: string[]) => ({ version: 1, modules: null, security: { version, capabilities } });
  const getProtocol = vi.fn(async () => offer(1, [control, 'future-control']));
  const run = () => jobToken(manifest, {}, tenant, 'JOB', { getProtocol });
  await expect(run()).resolves.toBe(token);
  for (const invalid of [offer(2, [control]), offer(1, []), offer(1, [control, control]), offer(1, [control, 'Bad'])]) {
    getProtocol.mockResolvedValueOnce(invalid);
    await expect(run()).rejects.toBeInstanceOf(JobTokenError);
  }
  getProtocol.mockRejectedValueOnce(new Error('offline'));
  await expect(run()).rejects.toBeInstanceOf(JobTokenError);
});

it('never falls back to the legacy Worker credential for a registered tenant', async () => {
  const getProtocol = vi.fn();
  await expect(jobToken(manifest, { JOB: token }, { ...tenant, vars: {} }, 'JOB', { getProtocol }))
    .rejects.toBeInstanceOf(JobTokenError);
  expect(getProtocol).not.toHaveBeenCalled();
});
