# Company sign-in

Shift signs people in with OpenID Connect. Microsoft Entra ID and Okta work as they come. An owner sets it up under
**Settings, Single sign-on**, and the page shows the redirect address the provider asks for.

## Microsoft Entra ID

1. **Enterprise applications, New application, Create your own application.** Choose the one that is not in the
   gallery. Sign-in and accounts then live in one place.
2. In its app registration, under **Authentication**, add the platform **Web** with the redirect address from Shift.
3. **Certificates & secrets:** create a client secret. Note when it ends: sign-in ends with it.
4. **Token configuration:** add the optional claim `email` to the ID token. For roles, add a **groups claim** with
   _Groups assigned to the application_ and assign those groups under **Users and groups**. Entra leaves out every group
   of a person who is in more than 200, and does not count nested groups here.
5. Under **Properties** of the enterprise application, turn on **Assignment required**, so the directory decides who
   gets in.

In Shift: the issuer is `https://login.microsoftonline.com/<directory ID>/v2.0`. `common` and `organizations` do not
work: they speak for no single company. The client ID is the application ID. A group in **Roles from claims** is its object ID, with the claim
`groups`.

## Okta

1. **Applications, Create App Integration, OIDC, Web Application**, with the redirect address from Shift. Assign the
   people or groups who may come in.
2. **Sign On, OpenID Connect ID Token:** the issuer is your Okta address. For roles, set the group claim `groups` to a
   filter that matches only the groups Shift needs. Okta refuses the sign-in of a person with more than 100 matches.

In Shift: the issuer is `https://<company>.okta.com`. A group in **Roles from claims** is its name, with the claim
`groups`.

## Then, for both

1. List your email domains and press **Check**. Publish the DNS records it shows, which prove the domains are yours.
2. Save, then **Test sign-in**. It signs you in for real at the provider and shows who you are and which role you would
   get. Nobody else notices.
3. Turn on **Require single sign-on**. Passwords then work for owners only, so a broken provider locks nobody out for
   good. Give owners a second factor.

If somebody cannot sign in, the page says why.

A role an administrator changed by hand stays. Shift changes a role only when the provider says something about it: a
person whose groups are missing from the token keeps the one they have.

## When somebody leaves

They cannot sign in any more, and their session ends when it is due. With single sign-on required, their tokens and
schedules pause too once their last sign-in is older than **Settings, Security** allows, 14 days unless you change it.

To end it at once, turn on **Accounts from the directory** and give the provider the address and the token. It is SCIM
2.0 for people; roles come from the sign-in, so do not send groups.

- **Entra ID:** in the same application, under **Provisioning**. The address is the tenant URL. `userName` has to be
  the address people sign in with: map it to `mail` if that differs from the user principal name.
- **Okta:** in an integration with SCIM provisioning, with HTTP header authentication. The unique identifier is
  `userName`. If your OIDC integration does not offer SCIM, use a second one for it.

## Without a provider

People sign in with a password. Under **Settings, Security**, require a second factor for owners and admins. Everybody
can set one up under **Settings, Account**.

An owner who lost password or phone gets a new way in on the hub's machine. It prints a link that works once:

```sh
docker compose exec hub node hub/src/admin.ts recover owner@example.com
```
