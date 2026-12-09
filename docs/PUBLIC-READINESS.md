# Public Release Readiness Checklist

Before switching repository visibility from **Private** to **Public** (or cutting a public release), verify:

- [x] **License**: MIT `LICENSE` file added at repository root.
- [x] **Security Policy**: `SECURITY.md` added for private vulnerability reporting.
- [x] **History Secret & PII Scan**: Verify no credentials, private domains, server paths, or unlicensed binary media exist in any commit (`git log --all`).
- [x] **Assets Audit**: Verify every binary asset under `public/assets/` is self-authored or properly licensed; site-specific media stays in gitignored `ops/site-assets/` and server `shared/site-assets/`.
- [ ] **GitHub Security Settings**: Enable **Secret scanning**, **Push protection**, and branch protection requiring `CI` checks on `main`.
