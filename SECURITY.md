# Security
Tokens are scoped per namespace; OAuth clients are allowlisted by configuration.
SMS bridge: only allowlisted numbers trigger execution, others are forwarded read-only.
Never commit real secrets; use .dev.vars locally and platform secrets in production.
Report vulnerabilities privately to the repository owner.
