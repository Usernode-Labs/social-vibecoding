# Email an app sends to its subscribers

An app can send a newsletter, or any other mail people asked for, without ever
seeing an address. Homeroom keeps the list, asks each address to confirm, adds
the unsubscribe link and sends the copies through Amazon SES. It is off until
an operator sets the keys below; until then the subscribe page says that email
is not on yet, and an app that asks to send is told the same.

It is separate from Homeroom's own mail (`docs/mail-brevo.md`): another
provider, another sending address and another list of addresses to leave alone.
Nothing an app sends can stop a sign-in code from arriving.

| File | What it does |
| --- | --- |
| `src/services/app-mail/index.js` | Lists, confirming, sending, limits, holding a community |
| `src/services/app-mail/ses.js` | The SES calls, and checking that a report is Amazon's |
| `src/services/app-mail/body.js` | An app's plain text to the email's HTML and text |
| `src/services/app-mail/look.js` | The look an app may ask for, checked, and the frame made from it |
| `src/routes/app-mail.js` | The subscribe pages, the app-facing API, the report webhook, the admin routes |
| `src/db/migrations/app-mail.sql` | The tables |

What an app calls is in `src/prompts/app-conventions.md`, "Email to
subscribers".

## Rules

- **People ask for it.** An address gets one email asking it to confirm, and
  nothing else until it does. An unanswered one is forgotten after 7 days.
- **A person sends.** Every issue is sent by a member pressing Send in the app;
  their token comes with the request. No app sends on a schedule or by itself.
- **One press leaves.** Every issue carries the link and the header mail
  programs use for their own Unsubscribe button. Leaving deletes the address.
- **No tracking.** No pixel, no rewritten links. Leave SES open and click
  tracking off in the configuration set.
- **Limits.** 2 issues a day for each app, `APP_MAIL_DAILY_MAX` emails a day
  for each community, 300 new subscribers a day for each app. An issue that
  would go past one is refused, never part sent.
- **Held when readers object.** Over 30 days, 3 complaints that are 0.3% of
  what a community sent, or 10 addresses that do not exist and are 5% of it,
  hold that community's email. Its waiting issues wait. A full admin lets it
  go in **Admin → Email delivery → From apps**, which also has a Hold button.

## A look of its own

An issue may carry a `look`: who it is from, a header picture, four colours
and one of three kinds of type. The email is then drawn in that frame in place
of Homeroom's logo and card. The words around the issue (why it arrived, the
unsubscribe link) are still the stored template's, so an admin's edit or a
translation of them reaches every look, and an app cannot leave them out.

The app names these things and never writes markup. A colour that would leave
the words hard to read is refused, and so is any picture that is not a public
file this app keeps in Homeroom's storage: a picture on another server could
say who opened the email. The look is stored with the issue at Send, so every
copy wears the same one.

## Turning it on

1. **A domain of its own.** Verify it in SES as an identity, with DKIM and a
   custom MAIL FROM. Do not reuse the domain sign-in codes come from.
2. **Production access.** A new SES account can only write to addresses it has
   verified. Ask Amazon for production access, and say that subscribers confirm
   first and can leave in one press.
3. **A configuration set**, with open and click tracking off, that publishes
   bounces and complaints to an SNS topic.
4. **An HTTPS subscription** on that topic to
   `https://<platform host>/api/mail/webhooks/ses`. Homeroom checks Amazon's
   signature and confirms the subscription itself. Set the topic's variable
   first: a message from any other topic is refused.
5. **An access key** for an identity allowed to call `ses:SendEmail`,
   `ses:CreateTenant` and `ses:CreateTenantResourceAssociation`, and nothing
   else.
6. **The privacy notice** names Amazon Web Services as the company that
   delivers app email, before the first one goes out.

| Key | Private | Meaning |
| --- | --- | --- |
| `APP_MAIL_SES_ACCESS_KEY_ID` | no | The access key's id |
| `APP_MAIL_SES_SECRET_ACCESS_KEY` | yes | Its secret |
| `APP_MAIL_FROM` | no | The address every app's email comes from. The name before it is the app's |
| `APP_MAIL_SES_IDENTITY_ARN` | no | The verified identity. Its region is the one used |
| `APP_MAIL_SES_CONFIGURATION_SET` | no | The configuration set's name |
| `APP_MAIL_SNS_TOPIC_ARN` | no | The topic reports come from |
| `APP_MAIL_DAILY_MAX` | no | Emails a day for one community (2000) |

They are platform variables (Admin → Platform, or the deploy's environment).
All but the last are needed; the **From apps** tab names the ones missing.
A staging copy never sends, whatever is set.

## Many communities on one account

Each community is a tenant of its own in SES, made before its first issue. SES
keeps its reputation apart and pauses it alone, so one community's bad list
does not stop the others. Homeroom's own hold above is the same idea, sooner.

## When something is wrong

- **Nothing goes out**: the **From apps** tab says which keys are missing. With
  all of them set, look for `app-mail` in the server log: SES names what it
  refused. Still in the sandbox is the usual one.
- **An issue is part sent**: SES asked us to slow down or is out, and the rest
  goes out within minutes of it answering again. One that could not go out in
  3 days is given up. A copy whose sending ended
  without an answer is counted as failed and never sent again, so nobody gets
  two.
- **No bounces or complaints ever show**: the SNS subscription is not
  confirmed, or the configuration set does not publish to it.
