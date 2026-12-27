# GHAROMI Admin Demo Android project
This is a local demo APK wrapper containing six fictional sample orders. It is NOT connected to the live storefront, a database, UPI or Razorpay.

## Build APK in GitHub Actions
1. Create a GitHub repository and upload these project files.
2. Open Actions tab and run "Build GHAROMI Admin APK" (or push to main).
3. Download the `gharomi-admin-demo-apk` artifact from the completed workflow run. Extract `app-debug.apk` and install it on Android.
The APK is a debug build for testing only; production requires a signed release build.
