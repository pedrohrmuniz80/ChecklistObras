import { initializeApp } from 'firebase/app';
import { getAuth } from 'firebase/auth';
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager, getDocsFromServer
} from 'firebase/firestore';

const firebaseConfig = {
  apiKey:            process.env.REACT_APP_FB_API_KEY     || "AIzaSyCpHs7rK8IaU6bLOu9U5atqLe_Zk-PNkkE",
  authDomain:        process.env.REACT_APP_FB_AUTH_DOMAIN || "check-list-obras.firebaseapp.com",
  projectId:         process.env.REACT_APP_FB_PROJECT_ID  || "check-list-obras",
  storageBucket:     process.env.REACT_APP_FB_BUCKET      || "check-list-obras.firebasestorage.app",
  messagingSenderId: process.env.REACT_APP_FB_SENDER_ID   || "154186862082",
  appId:             process.env.REACT_APP_FB_APP_ID      || "1:154186862082:web:8b12debd3789521894611b"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);

/* O banco guarda uma cópia no próprio aparelho. É isso que permite abrir as
 * vistorias e registrar itens sem internet: o que foi gravado fica em disco e
 * sobe sozinho quando a conexão volta, mesmo que o app tenha sido fechado. */
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
    cacheSizeBytes: 100 * 1024 * 1024
  })
});

/* Leitura direto do servidor. Usada antes de renomear ou excluir em cascata,
 * porque a cópia do aparelho pode não ter todos os itens. */
export const getDocsFresh = getDocsFromServer;
