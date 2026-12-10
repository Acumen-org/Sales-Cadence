import { handleTicket } from '@/lib/sandbox/bellwether-http';

export const dynamic = 'force-dynamic';

/** A problem Bellwether cannot clear by itself becomes a ticket for Biz Ops (src/lib/sandbox/bellwether-tickets.ts). */
export const POST = (req: Request) => handleTicket(req);
