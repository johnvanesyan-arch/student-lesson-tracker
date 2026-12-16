import { initializeApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import {
  getAuth, connectAuthEmulator, signInWithEmailAndPassword, signOut, onAuthStateChanged, sendPasswordResetEmail
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js";
import {
  getFirestore, connectFirestoreEmulator, collection, query, where, orderBy, limit,
  onSnapshot, getDocs, doc, getDoc, setDoc, updateDoc, deleteDoc
} from "https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js";
import { firebaseConfig, useEmulators } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
// The live project uses the Firestore database with ID "default"; the emulator uses the plain default one.
export const db = useEmulators ? getFirestore(app) : getFirestore(app, "default");

if (useEmulators) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
}

export {
  collection, query, where, orderBy, limit, onSnapshot, getDocs, doc, getDoc, setDoc, updateDoc, deleteDoc,
  signInWithEmailAndPassword, signOut, onAuthStateChanged, sendPasswordResetEmail
};
