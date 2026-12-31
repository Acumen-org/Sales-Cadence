import { handleSuppress } from '@/lib/sandbox/bellwether-http';

export const dynamic = 'force-dynamic';

/** Closed: answers 410. Nothing Bellwether sends marks anyone Do not contact here (contract 14.15). */
export const POST = (req: Request) => handleSuppress(req);
