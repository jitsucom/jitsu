-- not managed by prisma (a partial unique index cannot be written in schema.prisma)
-- JITSU-304: one verified or grandfathered owner per name, as a database fact. Without it two workspaces that prove the same name at
-- the same moment could both be recorded as verified; with it the second insert fails with a unique violation and is reported as
-- "held by another workspace". Safe to run repeatedly. Apply after `prisma db push` has created newjitsu."DomainClaim".
create unique index if not exists "DomainClaim_one_verified_owner"
    on newjitsu."DomainClaim" (domain)
    where status in ('verified', 'grandfathered');
