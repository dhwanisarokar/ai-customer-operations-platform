# Planned work

## Self-service organization email setup

- [ ] Let organization owners and admins choose a unique platform-provided receiving address in Channels.
- [ ] Extend the receiver to route each exact address to its owning organization.
- [ ] Let organization owners and admins register their own email domain through Channels using Resend's API.
- [ ] Display the DNS records and verification status returned by Resend.
- [ ] Verify domain ownership before activating an organization's address. Prevent conflicting claims across organizations.
- [ ] Automatically map a verified address to the organization that configured it.
- [ ] Show receiving and sending readiness separately, including configuration failures and retry options.
- [ ] Support disabling and disconnecting an address or domain.
- [ ] Verify tenant isolation, permissions, duplicate setup requests and webhook replay handling.

Organization admins manage DNS through their domain provider. The platform manages Resend registration, verification checks and address routing.

Deferred until after the current dashboard improvements. Confirm Resend's current domain limits and pricing before implementation.
