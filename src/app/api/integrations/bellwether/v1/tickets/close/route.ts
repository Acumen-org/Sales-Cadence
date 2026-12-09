import { handleTicketClose } from '@/lib/sandbox/bellwether-http';

export const dynamic = 'force-dynamic';

/** Bellwether reports the problem cleared: its open ticket closes (src/lib/sandbox/bellwether-tickets.ts). */
export const POST = (req: Request) => handleTicketClose(req);
