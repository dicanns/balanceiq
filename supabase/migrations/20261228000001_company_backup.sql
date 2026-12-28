-- Cloud backup: a full copy of a company's books, sealed on the owner's computer
-- with a key only the owner holds, and kept in private storage. Served by the
-- company-backup edge function.
--
-- Nothing stored here can open a backup. company_backup_keys holds what a second
-- computer needs to work the key out again from the owner's recovery code (a
-- salt and the scrypt settings) and an id that tells a right code from a wrong
-- one; never the key, never the code. Every table is closed to the app's own
-- roles: only the edge function (service role) reads or writes them, and it
-- takes the company from the caller's sign-in.

-- One key record per company.
CREATE TABLE IF NOT EXISTS public.company_backup_keys (
  org_id     uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
  key_id     text NOT NULL,
  salt       text NOT NULL,
  kdf        jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per backup. completed_at is set once the sealed file is in storage;
-- sha256 and size_bytes are those of the sealed file.
CREATE TABLE IF NOT EXISTS public.company_backups (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  company_id     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  completed_at   timestamptz,
  size_bytes     bigint NOT NULL,
  sha256         text NOT NULL,
  schema_version integer NOT NULL,
  app_version    text NOT NULL,
  key_id         text NOT NULL,
  object_path    text NOT NULL
);
CREATE INDEX IF NOT EXISTS company_backups_org ON public.company_backups (org_id, created_at DESC);

-- The documents of the vault, sent once each and named by the hash of their
-- content (the hash of the document itself, before sealing).
CREATE TABLE IF NOT EXISTS public.company_backup_files (
  org_id       uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  sha256       text NOT NULL,
  size_bytes   bigint NOT NULL,
  key_id       text NOT NULL,
  object_path  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, sha256)
);

ALTER TABLE public.company_backup_keys  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_backups      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_backup_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.company_backup_keys, public.company_backups, public.company_backup_files FROM anon, authenticated;

-- Private storage. No policy is added on storage.objects for this bucket, so a
-- signed-in user cannot list, read or write it directly: every file moves
-- through a link the edge function signs for one path and a few minutes.
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('company-backups', 'company-backups', false, 52428800)
ON CONFLICT (id) DO NOTHING;
