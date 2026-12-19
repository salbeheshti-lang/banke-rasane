import { notFound } from 'next/navigation';
import BrowserVideoTranscodeHarness from './harness';

export const dynamic = 'force-dynamic';

export default function BrowserVideoTranscodeTestPage() {
  if (process.env.BANKRESANEH_E2E_TEST !== '1') notFound();
  return <BrowserVideoTranscodeHarness />;
}
