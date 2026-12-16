// Settings for your Firebase project (student-lesson-tracker-e42f5). These are public client values, safe to ship with the app.
export const firebaseConfig = {
  apiKey: "AIzaSyCXt1Y4cc0T4labU6vE5qvT_Z7F9S9-JnE",
  authDomain: "student-lesson-tracker-e42f5.firebaseapp.com",
  projectId: "student-lesson-tracker-e42f5",
  appId: "1:1025217291527:web:bcdb73a793d4d5a8cb91a2"
};

// When opened on localhost the app talks to the Firebase emulators instead of the real project.
export const useEmulators = ["localhost", "127.0.0.1"].indexOf(window.location.hostname) !== -1;
