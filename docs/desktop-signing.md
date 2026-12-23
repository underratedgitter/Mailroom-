# Signing the desktop app: owner guide

The build is ready for signing. You need to buy two accounts and add nine secrets to GitHub. Until then every installer is built unsigned and says so.

You can do Mac first and Windows later, or the other way round. Each one switches on by itself when all of its secrets are there.

Prices were read on the sellers' own pages on 24 December 2026. Tax and currency exchange come on top.

## 1. What to buy

| | Mac | Windows |
| --- | --- | --- |
| Account | [Apple Developer Program](https://developer.apple.com/programs/enroll/) | [SSL.com](https://www.ssl.com/) code signing certificate (OV) plus eSigner cloud signing |
| Price | 99 USD a year, or local currency where Apple offers it | Certificate 129 USD a year, plus eSigner Tier 1 at 15 USD a month (240 signings a month) |
| What you need | To enrol as a company: a D-U-N-S number. The name you enrol with is the name users see. | Business documents that SSL.com checks before it issues the certificate |

One Windows build uses about four signings.

**Why SSL.com.** It accepts businesses in India, keeps the key in its own hardware so there is no USB token, and can sign from GitHub's computers without anyone present. Microsoft's own service (Azure Artifact Signing) does not accept businesses in India. Certum's cloud certificate needs a code from a phone app, and we found no official way to run it unattended.

**Do not pay extra for an EV certificate to avoid the Windows warning.** Microsoft removed that advantage in 2024. With OV or EV, SmartScreen may warn about a new app until enough people have downloaded it.

If you choose another Windows provider, only `desktop/scripts/sign-windows.mjs` and the secret names in the workflow and this guide change.

## 2. Prepare GitHub, before adding any secret

1. Repository **Settings > Environments > New environment**. Name it exactly `desktop-signing`.
2. Under **Deployment branches and tags**, choose **Selected branches and tags** and add one rule: the branch `main`. Add no tags.
3. Optional: add yourself under **Required reviewers**, so each run waits for your approval.
4. Protect `main` so that changes arrive only through reviewed pull requests. Anyone who can change `main` can use the certificates.

On GitHub's free plan, environment secrets work only in a public repository. A private one needs a paid plan.

Add the secrets below to this environment, not to the repository's general secrets. General secrets can be read by workflows on other branches.

## 3. Mac secrets

1. On a Mac, open Keychain Access, then **Certificate Assistant > Request a Certificate From a Certificate Authority**, and save the request to disk.
2. On developer.apple.com, under **Certificates**, create a **Developer ID Application** certificate from that request. If Apple asks which intermediate to use, pick the G2 one; the older one expires on 1 February 2027.
3. Open the downloaded certificate so that it joins its key in Keychain Access. Right-click it, export it as a `.p12` file and give it a strong password.
4. On [App Store Connect](https://appstoreconnect.apple.com/), open **Users and Access > Integrations > App Store Connect API > Team Keys** and create a key. Use a team key; individual keys cannot notarize. Start with the **Developer** role. If Apple refuses it, use **App Manager**. Download the `.p8` file; Apple lets you download it only once.

| Secret | Value |
| --- | --- |
| `MAC_CERTIFICATE_P12_BASE64` | Run `base64 -i certificate.p12 \| pbcopy`, then paste |
| `MAC_CERTIFICATE_PASSWORD` | The password you gave the `.p12` file |
| `APPLE_API_KEY_P8_BASE64` | Run `base64 -i AuthKey_XXXX.p8 \| pbcopy`, then paste |
| `APPLE_API_KEY_ID` | The key ID shown next to the key |
| `APPLE_API_ISSUER` | The issuer ID shown above the list of keys |

Keep the `.p12`, its password and the `.p8` in a password manager. Then delete the loose files.

## 4. Windows secrets

1. Order the OV code signing certificate with eSigner, and pass SSL.com's checks.
2. Open the order in your SSL.com account and create the PIN. A QR code appears. **Copy the secret code shown with it.** The page does not show it again after a reload.

| Secret | Value |
| --- | --- |
| `ESIGNER_USERNAME` | SSL.com user name |
| `ESIGNER_PASSWORD` | SSL.com password |
| `ESIGNER_CREDENTIAL_ID` | The eSigner credential ID shown with the certificate order |
| `ESIGNER_TOTP_SECRET` | The secret code shown with the QR code |

These four together can sign software in your name. Use a password that you use nowhere else.

## 5. Test it

1. On GitHub: **Actions > Desktop release > Run workflow**, branch `main`. It publishes nothing. It only leaves files on the run's page for 14 days.
2. Read the names of the files at the bottom of the run:
   - `mailroom-macOS-signed`, `mailroom-Windows-signed`: signed and checked.
   - A name ending in `-unsigned`: none of that platform's secrets were found. The installers inside also have `-unsigned` in their names.
   - No file and a red run: something was missing or failed. Look for the line that starts with `Release stopped` or `Signature check failed`.
3. Download the Mac file for your computer (`arm64` for Apple chips, `x64` for Intel) with a browser, install it and open it. macOS should say that Apple checked it and found no malicious software. This step matters: it is the first time the app runs with a real certificate.
4. On Windows, download and run the installer. The publisher should be your business name. SmartScreen may still warn while the app is new.
5. Send a test campaign to yourself from each app.

The "Desktop app" workflow still builds unsigned test installers for pull requests. It never sees the secrets.

## 6. When something expires

| What | What happens | What to do |
| --- | --- | --- |
| Mac certificate | Copies you already signed still install and run. You cannot sign new ones. | Create a new one (section 3) and replace the two `MAC_` secrets |
| Apple membership | You cannot sign or notarize new versions. | Renew it |
| Windows certificate | Copies already signed stay valid, because each signature carries a timestamp. You cannot sign new ones. | Renew at SSL.com, then update the credential ID and the secret code if they changed |

Put the dates in your calendar, one month early.

## 7. When something leaks

Act the same day, in this order.

1. Delete the secrets from the `desktop-signing` environment. New builds then come out unsigned.
2. **Apple API key:** revoke it in App Store Connect, under Team Keys. Released apps are not affected.
3. **Mac certificate or its password:** ask Apple to revoke the certificate by writing to product-security@apple.com. After that nobody can newly install any app signed with it, including your own older versions, so be ready to publish a new one.
4. **SSL.com details:** change the password, reset the eSigner PIN and QR code, and ask SSL.com support to revoke the certificate if anything may have been signed with it. Windows may then reject your older installers too.
5. Create new credentials, add them, run the release workflow and publish the new installers. Tell users if someone else may have signed anything in your name.
6. Look through the "Desktop release" runs and the recent changes on `main` for anything you do not recognise.

## 8. How it is built

- **Permissions given to the Mac app: one.** `com.apple.security.cs.allow-jit` lets the JavaScript engine run. Without it the app crashes at start (tested on an Intel Mac). Left out: `allow-unsigned-executable-memory` (only old Electron versions needed it), `disable-library-validation` (needed only when the app has no real certificate), and the network and file permissions (they are only for sandboxed apps, which this is not).
- **All or nothing.** All secrets for a platform means signed, none means unsigned, anything between stops the build. If signing or notarization fails, the build stops.
- **Checked afterwards.** A separate step without secrets opens the finished files. On the Mac it checks the Developer ID, Apple's notarization, the attached ticket, the hardened runtime and the timestamp. On Windows it checks every program file and the installer.
- **The app identifier stays `io.github.underratedgitter.mailroom`.** Nothing about signing needs a new one, and users never see it. If it changed, Windows would treat the app as a different program and list it twice, and macOS would forget the permissions given to the old one. The user's data folder depends on the app's name, not on the identifier.
