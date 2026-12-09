<!-- ci:begin (vctrchappot/ci scripts/onboard.sh) -->

## CI

CraftPanel's existing workflow still runs its cross-platform, installer, deployment, browser and site checks. The shared CI onboarding script generated `.github/ci.json` and kept `.github/workflows/ci.yml` in place. A future migration should carry over the existing jobs, including `test:deployment`, `test:e2e` and `test:site`.

Run the project's checks locally before pushing. Push once per goal. Open pull requests as drafts and mark them ready when the work is done.
<!-- ci:end -->

## Vercel Deployment Cleanup

When publishing new changes to Vercel, check and automatically delete old Vercel deployments for this project to keep Deployment Storage usage low:

- **Keep:**
  - The current live production deployment and any deployment with an active custom domain/alias.
  - The **3 most recent `READY` production deployments** for rollback safety.
  - Any `READY` preview deployments created within the last **14 days**.
- **Delete:**
  - All preview deployments older than **14 days**.
  - All `CANCELED`, `ERROR`, or `BLOCKED` deployments (unless aliased).
  - All production deployments older than the 3 most recent `READY` ones (unless live or aliased).
- **Safety:** Always delete by specific deployment ID (`vercel remove <dpl_id> --confirm-name <dpl_id>`). Never pass a bare project name to `vercel remove`.
