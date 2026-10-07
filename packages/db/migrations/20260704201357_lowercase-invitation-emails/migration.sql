-- Custom SQL migration file, put your code below! --
UPDATE "organization_invitation" SET "email" = lower("email") WHERE "email" <> lower("email");
