import React, { useState, useEffect, useRef, useMemo } from 'react';
import { signInWithEmailAndPassword, signOut, onAuthStateChanged } from 'firebase/auth';
import {
  collection, onSnapshot, addDoc, updateDoc, doc, setDoc,
  getDoc, getDocFromCache, query, where, writeBatch, deleteField, arrayUnion,
  orderBy, limit, startAfter, documentId
} from 'firebase/firestore';
import {
  Camera, CheckCircle, Circle, Trash2, FileText, ArrowLeft, BarChart3,
  Filter, Printer, Building2, LogOut, Pencil, Settings, X, Undo, MousePointer2,
  PaintBucket, Image as ImageIcon, RotateCcw, Archive, WifiOff, UploadCloud
} from 'lucide-react';
import { auth, db, getDocsFresh } from './firebase';
import './App.css';

/* ------------------------------------------------------------------ *
 * Configuração
 * ------------------------------------------------------------------ */
const collectionPath = 'checklists';   // registro da vistoria (leve: só a miniatura)
const photosPath = 'photos';           // foto em tamanho cheio, um documento por vistoria

const EMAILS_GERENCIA = [
  'pedro.ctr@deville.com.br', 'stephanie.ctr@deville.com.br',
  'alan.ctr@deville.com.br', 'raphael.ctr@deville.com.br', 'jessica.ctr@deville.com.br'
];

const INITIAL_PROJECTS = [
  { id: 'DCWB-WC', name: 'DCWB - WCs 24 Horas' },
  { id: 'DPOA-APT', name: 'DPOA - Reforma Apartamentos 6º Andar' },
  { id: 'DCGB-WC', name: 'DCGB - WC do Espaço Gourmet' },
  { id: 'DSSA-LOBBY', name: 'DSSA - Reforma Lobby' },
];

const STAGES = {
  'DCWB-WC': [
    { id: 'st3', name: 'ETAPA 03 - PAV 10 E 11', locations: ['1009', '1010', '1011', '1012', 'Suite 1013', '1109', '1110', '1111', '1112', 'Corredor Pav. 10', 'Corredor Pav. 11'] },
    { id: 'st4', name: 'ETAPA 04 - PAV 8 E 9', locations: ['809', '810', '811', '812', 'Suite 813', '909', '910', '911', '912', 'Corredor Pav. 8', 'Corredor Pav. 9'] },
  ]
};

const DISCIPLINES = ['Civil', 'Pintura', 'Hidráulica', 'Elétrica', 'Manutenção', 'Limpeza', 'Marcenaria', 'Marmoraria', 'EC'];
const COLORS = ['#ef4444', '#eab308', '#3b82f6', '#000000', '#ffffff'];

const PHOTO_MAX = 1280;
const PHOTO_QUALITY = 0.72;
const PHOTO_BYTES_LIMIT = 900000;  // margem sob o teto de 1 MB por documento
const THUMB_MAX = 240;
const THUMB_QUALITY = 0.65;
const IN_QUERY_LIMIT = 30;
const PAGE_SIZE = 20;
const MAX_HISTORY = 10;
const PRINT_WARN_AT = 60;
const SLOW_BOOT_MS = 6000;
const BOOT_TIMEOUT_MS = 20000;
const MIGRATION_CHUNK = 15;
const DRAFT_KEY = 'vistoriapro-rascunho-v1';
const LOGO_URL = `${process.env.PUBLIC_URL || ''}/logo-deville.png`;

/* ------------------------------------------------------------------ *
 * Helpers de imagem
 * ------------------------------------------------------------------ */
const fitInside = (w, h, maxSize) => {
  if (w >= h) {
    return w > maxSize ? { width: maxSize, height: Math.round(h * maxSize / w) } : { width: w, height: h };
  }
  return h > maxSize ? { width: Math.round(w * maxSize / h), height: maxSize } : { width: w, height: h };
};

const drawToDataUrl = (source, sw, sh, maxSize, quality) => {
  const { width, height } = fitInside(sw, sh, maxSize);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(source, 0, 0, width, height);
  const out = canvas.toDataURL('image/jpeg', quality);
  canvas.width = 0; canvas.height = 0;   // devolve o buffer na hora
  return out;
};

const resizeToDataUrl = (src, maxSize, quality) => new Promise((resolve, reject) => {
  const img = new Image();
  img.onload = () => {
    try { resolve(drawToDataUrl(img, img.width, img.height, maxSize, quality)); }
    catch (e) { reject(e); }
  };
  img.onerror = reject;
  img.src = src;
});

/* Lê um arquivo (galeria ou câmera do sistema) gastando o mínimo de memória.
 * createImageBitmap permite liberar o bitmap na hora com close(), em vez de
 * esperar o coletor de lixo, e ainda corrige a rotação pelo EXIF. */
const fileToDataUrl = async (file, maxSize, quality) => {
  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      const out = drawToDataUrl(bitmap, bitmap.width, bitmap.height, maxSize, quality);
      bitmap.close();
      return out;
    } catch (err) {
      if (bitmap) { try { bitmap.close(); } catch (e) { /* ignora */ } }
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try { return await resizeToDataUrl(objectUrl, maxSize, quality); }
  finally { URL.revokeObjectURL(objectUrl); }
};

// Garante que a foto cabe com folga em um documento do Firestore.
const fitDocumentLimit = async (dataUrl) => {
  let out = dataUrl;
  let quality = PHOTO_QUALITY;
  while (out.length > PHOTO_BYTES_LIMIT && quality > 0.35) {
    quality -= 0.12;
    out = await resizeToDataUrl(out, PHOTO_MAX, quality);
  }
  return out;
};

/* Junta o que está fixo no código com o que foi cadastrado no banco. Um
 * cadastro com o mesmo ID vale por cima do fixo: é assim que as obras e
 * etapas originais também podem ser renomeadas e arquivadas. */
const mergeById = (base, custom) => {
  const overrides = new Map(custom.map(c => [c.id, c]));
  const baseIds = new Set(base.map(b => b.id));
  return [
    ...base.map(b => ({ ...b, ...(overrides.get(b.id) || {}) })),
    ...custom.filter(c => !baseIds.has(c.id))
  ];
};
const isBuiltInProject = (id) => INITIAL_PROJECTS.some(p => p.id === id);
const isBuiltInStage = (id) => Object.values(STAGES).some(list => list.some(s => s.id === id));
const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const newItemId = () => doc(collection(db, collectionPath)).id;

const isDataUrl = (value) => typeof value === 'string' && value.startsWith('data:');

/* ------------------------------------------------------------------ *
 * Rascunho — sobrevive ao app ser encerrado pelo sistema
 * ------------------------------------------------------------------ */
const readDraft = () => {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
};
const writeDraft = (draft) => {
  try { window.localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch (e) { /* cheio ou bloqueado */ }
};
const clearDraft = () => {
  try { window.localStorage.removeItem(DRAFT_KEY); } catch (e) { /* ignora */ }
};
const draftHasContent = (d) => !!d && !!(d.photo || d.description || d.discipline || d.formLocation);

/* ------------------------------------------------------------------ *
 * Componente
 * ------------------------------------------------------------------ */
export default function App() {
  const [user, setUser] = useState(null);
  const [role, setRole] = useState('partner');
  const [roleSource, setRoleSource] = useState('db');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loadingAuth, setLoadingAuth] = useState(true);
  const [cadastrosReady, setCadastrosReady] = useState(false);
  const [itemsReady, setItemsReady] = useState(false);
  const [booted, setBooted] = useState(false);
  const [slowBoot, setSlowBoot] = useState(false);
  const [view, setView] = useState('dashboard');

  const [items, setItems] = useState([]);
  const [loadingItems, setLoadingItems] = useState(false);
  const [projectAccess, setProjectAccess] = useState({});
  const [customProjects, setCustomProjects] = useState([]);
  const [customStages, setCustomStages] = useState([]);
  const [customLocations, setCustomLocations] = useState([]);

  const [selectedProject, setSelectedProject] = useState(null);
  const [selectedStage, setSelectedStage] = useState(null);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [configProject, setConfigProject] = useState(null);
  const [newPartnerEmail, setNewPartnerEmail] = useState('');

  // true = cheguei na lista navegando por Obras → Etapa → Local (os filtros
  // ficam escondidos porque o caminho já definiu o recorte).
  // false = entrei pela aba Checklists, e aí quero todos os filtros à mão.
  const [drillMode, setDrillMode] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [pickedDisciplines, setPickedDisciplines] = useState([]);  // vazio = todas
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const [editingItem, setEditingItem] = useState(null);
  const [photo, setPhoto] = useState(null);
  const [photoDirty, setPhotoDirty] = useState(false);
  const [loadingPhoto, setLoadingPhoto] = useState(false);
  const [saving, setSaving] = useState(false);
  const [description, setDescription] = useState('');
  const [discipline, setDiscipline] = useState('');
  const [lightbox, setLightbox] = useState(null);

  const [formProject, setFormProject] = useState('');
  const [formStage, setFormStage] = useState('');
  const [formLocation, setFormLocation] = useState('');

  const [pendingDraft, setPendingDraft] = useState(null);
  const [migration, setMigration] = useState(null);

  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState('');
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const galleryInputRef = useRef(null);
  const systemCameraInputRef = useRef(null);

  const [isMarking, setIsMarking] = useState(false);
  const canvasRef = useRef(null);
  const snapshotRef = useRef(null);
  const isDrawingRef = useRef(false);
  const startPosRef = useRef({ x: 0, y: 0 });
  const [drawMode, setDrawMode] = useState('pencil');
  const [color, setColor] = useState(COLORS[0]);
  const [drawingHistory, setDrawingHistory] = useState([]);

  const userEmail = (user?.email || '').toLowerCase();
  const lastUidRef = useRef(undefined);

  const [newId, setNewId] = useState(null);        // ID do registro novo, definido antes de salvar
  const [editMode, setEditMode] = useState(false); // lápis e lixeira em obras, etapas e locais
  const [busy, setBusy] = useState('');
  const [online, setOnline] = useState(navigator.onLine !== false);
  const savingRef = useRef(false);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  // Pede ao navegador para não descartar os registros que ainda não subiram.
  useEffect(() => {
    if (user && navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  }, [user]);

  /* ---------------- Auth + listeners de cadastro ---------------- */
  useEffect(() => {
    let unsubs = [];
    const unsubscribeAuth = onAuthStateChanged(auth, async (loggedUser) => {
      unsubs.forEach(u => u());
      unsubs = [];

      setUser(loggedUser);
      setLoadingAuth(false);

      const uid = loggedUser ? loggedUser.uid : null;
      if (uid !== lastUidRef.current) {
        lastUidRef.current = uid;
        setCadastrosReady(false);
        setItemsReady(false);
        setBooted(false);
        setSlowBoot(false);
      }

      if (!loggedUser) {
        setRole('partner');
        setItems([]);
        setProjectAccess({});
        setCustomProjects([]); setCustomStages([]); setCustomLocations([]);
        return;
      }

      const email = loggedUser.email.toLowerCase();

      const applyRole = (snap) => {
        const inList = EMAILS_GERENCIA.includes(email);
        if (snap && snap.exists()) {
          setRole(snap.data().role === 'manager' ? 'manager' : 'partner');
          setRoleSource('db');
        } else {
          setRole(inList ? 'manager' : 'partner');
          setRoleSource(!snap ? 'error' : (inList ? 'fallback' : 'db'));
        }
      };
      // Usa primeiro o perfil guardado no aparelho, para não travar a abertura
      // com internet fraca, e confere com o servidor em seguida.
      const roleRef = doc(db, 'roles', email);
      const stillHere = () => auth.currentUser && auth.currentUser.uid === loggedUser.uid;
      let savedRole = null;
      try { savedRole = await getDocFromCache(roleRef); } catch (e) { /* primeira vez neste aparelho */ }
      if (savedRole && savedRole.exists()) {
        applyRole(savedRole);
        getDoc(roleRef).then(snap => { if (stillHere()) applyRole(snap); }).catch(() => {});
      } else {
        let snap = null;
        try { snap = await getDoc(roleRef); }
        catch (e) { console.warn('Não foi possível ler o perfil em /roles.', e); }
        if (!stillHere()) return;
        applyRole(snap);
      }
      if (!stillHere()) return;

      const arrived = new Set();
      const markArrived = (name) => {
        arrived.add(name);
        if (arrived.size === 4) setCadastrosReady(true);
      };

      unsubs.push(onSnapshot(collection(db, 'project_access'), (snap) => {
        const accessMap = {};
        snap.docs.forEach(d => { accessMap[d.id] = d.data().authorizedEmails || []; });
        setProjectAccess(accessMap);
        markArrived('project_access');
      }, () => markArrived('project_access')));

      unsubs.push(onSnapshot(collection(db, 'custom_projects'), (snap) => {
        setCustomProjects(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        markArrived('custom_projects');
      }, () => markArrived('custom_projects')));

      unsubs.push(onSnapshot(collection(db, 'custom_stages'), (snap) => {
        setCustomStages(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        markArrived('custom_stages');
      }, () => markArrived('custom_stages')));

      unsubs.push(onSnapshot(collection(db, 'custom_locations'), (snap) => {
        setCustomLocations(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        markArrived('custom_locations');
      }, () => markArrived('custom_locations')));
    });

    return () => { unsubscribeAuth(); unsubs.forEach(u => u()); };
  }, []);

  const ALL_PROJECTS = useMemo(() => mergeById(INITIAL_PROJECTS, customProjects), [customProjects]);
  const ACTIVE_PROJECTS = useMemo(() => ALL_PROJECTS.filter(p => !p.archived), [ALL_PROJECTS]);
  const ARCHIVED_PROJECTS = useMemo(() => ALL_PROJECTS.filter(p => p.archived), [ALL_PROJECTS]);

  const visibleProjects = useMemo(() => (
    role === 'manager'
      ? ACTIVE_PROJECTS
      : ACTIVE_PROJECTS.filter(p => (projectAccess[p.id] || []).includes(userEmail))
  ), [ACTIVE_PROJECTS, projectAccess, role, userEmail]);

  const getStages = (projectId) => mergeById(
    STAGES[projectId] || [], customStages.filter(s => s.projectId === projectId)
  );
  const getLocations = (stage) => {
    if (!stage) return [];
    const hidden = stage.hiddenLocations || [];
    return Array.from(new Set([
      ...(stage.locations || []).filter(l => !hidden.includes(l)),
      ...customLocations.filter(l => l.stageId === stage.id).map(l => l.name)
    ]));
  };

  // Obra arquivada abre só para consulta.
  const readOnly = !!ALL_PROJECTS.find(p => p.id === selectedProject?.id)?.archived;

  const visibleIdsKey = useMemo(
    () => visibleProjects.map(p => p.id).sort().join('|'),
    [visibleProjects]
  );

  const selectedProjectId = selectedProject?.id || null;
  const selectedStageId = selectedStage?.id || null;

  /* ---------------- Listener de itens, com escopo ---------------- */
  useEffect(() => {
    if (!user) { setItems([]); return; }
    if (!cadastrosReady) return;

    const visibleIds = visibleIdsKey ? visibleIdsKey.split('|') : [];
    let q;

    if (selectedProjectId) {
      if (role !== 'manager' && !visibleIds.includes(selectedProjectId)) {
        setItems([]); setItemsReady(true); return;
      }
      q = query(collection(db, collectionPath), where('projectId', '==', selectedProjectId));
    } else if (role === 'manager' && visibleIds.length > IN_QUERY_LIMIT) {
      q = collection(db, collectionPath);
    } else {
      if (visibleIds.length === 0) { setItems([]); setItemsReady(true); return; }
      q = query(collection(db, collectionPath), where('projectId', 'in', visibleIds.slice(0, IN_QUERY_LIMIT)));
    }

    setLoadingItems(true);
    const unsub = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
      setItems(
        snap.docs
          .map(d => ({ id: d.id, ...d.data(), pendingSync: d.metadata.hasPendingWrites }))
          .filter(i => selectedProjectId || visibleIds.includes(i.projectId))
          .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      );
      setLoadingItems(false);
      setItemsReady(true);
    }, (err) => {
      console.error('Erro ao carregar vistorias:', err);
      setLoadingItems(false);
      setItemsReady(true);
    });

    return () => unsub();
  }, [user, role, selectedProjectId, visibleIdsKey, cadastrosReady]);

  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [selectedProjectId, selectedStageId, selectedLocation, statusFilter, pickedDisciplines]);

  /* ---------------- Abertura ---------------- */
  useEffect(() => {
    if (booted || !user) return;
    if (cadastrosReady && itemsReady) setBooted(true);
  }, [booted, user, cadastrosReady, itemsReady]);

  useEffect(() => {
    if (booted || !user) return;
    const slow = window.setTimeout(() => setSlowBoot(true), SLOW_BOOT_MS);
    const giveUp = window.setTimeout(() => setBooted(true), BOOT_TIMEOUT_MS);
    return () => { window.clearTimeout(slow); window.clearTimeout(giveUp); };
  }, [booted, user]);

  // Ao abrir, verifica se ficou um registro pela metade da sessão anterior.
  useEffect(() => {
    if (!booted) return;
    const draft = readDraft();
    if (!draftHasContent(draft)) return;
    (async () => {
      // O app pode ter sido fechado logo depois de salvar: nesse caso o
      // registro já existe e oferecer o rascunho criaria um item repetido.
      if (draft.newId) {
        try {
          const saved = await getDocFromCache(doc(db, collectionPath, draft.newId));
          if (saved.exists()) { clearDraft(); return; }
        } catch (e) { /* não foi salvo */ }
      }
      setPendingDraft(draft);
    })();
  }, [booted]);

  /* ---------------- Rascunho automático ----------------
   * O Android encerra o app enquanto a câmera do sistema está aberta.
   * Guardar o formulário em disco transforma isso num aborrecimento
   * pequeno em vez de perder a vistoria inteira. */
  useEffect(() => {
    if (view !== 'form' || saving) return;
    // Só abrir um item para editar não gera rascunho.
    if (editingItem && !photoDirty
      && description === (editingItem.description || '')
      && discipline === (editingItem.discipline || '')
      && formProject === editingItem.projectId
      && formStage === editingItem.stageId
      && formLocation === editingItem.locationId) return;
    const timer = window.setTimeout(() => {
      writeDraft({
        formProject, formStage, formLocation,
        description, discipline, photo, photoDirty,
        editingId: editingItem ? editingItem.id : null,
        newId: editingItem ? null : newId,
        savedAt: new Date().toISOString()
      });
    }, 600);
    return () => window.clearTimeout(timer);
  }, [view, formProject, formStage, formLocation, description, discipline, photo, photoDirty, editingItem, newId, saving]);

  /* ---------------- Câmera dentro do app ----------------
   * A câmera do sistema tira o app da tela, e é justamente aí que o
   * Android o encerra por falta de memória. Capturando aqui dentro,
   * o app nunca sai do primeiro plano. */
  useEffect(() => {
    if (!cameraOn) return;
    let cancelled = false;
    const videoEl = videoRef.current;

    (async () => {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('sem suporte');
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 960 }
          },
          audio: false
        });
        if (cancelled) { stream.getTracks().forEach(t => t.stop()); return; }
        streamRef.current = stream;
        if (videoEl) {
          videoEl.srcObject = stream;
          try { await videoEl.play(); } catch (e) { /* autoplay */ }
        }
      } catch (e) {
        if (!cancelled) {
          setCameraError('Não consegui abrir a câmera aqui dentro. Use "Câmera do celular" ou "Galeria".');
        }
      }
    })();

    return () => {
      cancelled = true;
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(t => t.stop());
        streamRef.current = null;
      }
      if (videoEl) videoEl.srcObject = null;
    };
  }, [cameraOn]);

  const shootPhoto = () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) return;
    try {
      const dataUrl = drawToDataUrl(video, video.videoWidth, video.videoHeight, PHOTO_MAX, PHOTO_QUALITY);
      setPhoto(dataUrl);
      setPhotoDirty(true);
      setCameraOn(false);
      setCameraError('');
    } catch (e) {
      setCameraError('Não foi possível capturar a imagem. Tente novamente.');
    }
  };

  const handleFilePicked = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const dataUrl = await fileToDataUrl(file, PHOTO_MAX, PHOTO_QUALITY);
      setPhoto(dataUrl);
      setPhotoDirty(true);
      setCameraOn(false);
    } catch (err) {
      alert('Não foi possível ler a imagem. Tente novamente.');
    }
  };

  /* ---------------- Foto em tamanho cheio ---------------- */
  const loadFullPhoto = async (item) => {
    if (isDataUrl(item.photoUrl)) return item.photoUrl;   // item antigo, ainda não migrado
    const snap = await getDoc(doc(db, photosPath, item.id));
    return snap.exists() ? snap.data().photoUrl : null;
  };

  const openPhoto = async (item) => {
    setLightbox({ loading: true });
    try {
      const url = await loadFullPhoto(item);
      setLightbox(url ? { url } : { error: true });
    } catch (e) {
      setLightbox({ error: true });
    }
  };

  /* ---------------- Editor de marcação ---------------- */
  useEffect(() => {
    if (!isMarking || !canvasRef.current || !photo) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const img = new Image();
    img.onload = () => {
      canvas.width = img.width;
      canvas.height = img.height;
      ctx.drawImage(img, 0, 0);
      setDrawingHistory([canvas.toDataURL('image/jpeg', 0.92)]);
    };
    img.onerror = () => alert('Não foi possível abrir a foto para marcação.');
    img.src = photo;
  }, [isMarking, photo]);

  const getPos = (e) => {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const point = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || e;
    return { x: (point.clientX - rect.left) * scaleX, y: (point.clientY - rect.top) * scaleY };
  };

  const strokeWidth = () => {
    const canvas = canvasRef.current;
    return Math.max(3, Math.round((canvas ? canvas.width : 600) / 200));
  };

  const startDrawing = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { x, y } = getPos(e);
    startPosRef.current = { x, y };
    isDrawingRef.current = true;

    const snap = document.createElement('canvas');
    snap.width = canvas.width;
    snap.height = canvas.height;
    snap.getContext('2d').drawImage(canvas, 0, 0);
    snapshotRef.current = snap;

    if (drawMode === 'pencil') {
      const ctx = canvas.getContext('2d');
      ctx.beginPath();
      ctx.moveTo(x, y);
    }
  };

  const draw = (e) => {
    if (!isDrawingRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const { x, y } = getPos(e);
    const start = startPosRef.current;

    ctx.lineWidth = strokeWidth();
    ctx.strokeStyle = color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (drawMode === 'pencil') { ctx.lineTo(x, y); ctx.stroke(); return; }

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(snapshotRef.current, 0, 0);
    ctx.beginPath();

    if (drawMode === 'circle') {
      const radius = Math.hypot(x - start.x, y - start.y);
      ctx.arc(start.x, start.y, radius, 0, 2 * Math.PI);
      ctx.stroke();
    } else if (drawMode === 'arrow') {
      const headlen = Math.max(15, ctx.lineWidth * 4);
      const angle = Math.atan2(y - start.y, x - start.x);
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(x, y);
      ctx.lineTo(x - headlen * Math.cos(angle - Math.PI / 6), y - headlen * Math.sin(angle - Math.PI / 6));
      ctx.moveTo(x, y);
      ctx.lineTo(x - headlen * Math.cos(angle + Math.PI / 6), y - headlen * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    }
  };

  const stopDrawing = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    if (snapshotRef.current) { snapshotRef.current.width = 0; snapshotRef.current = null; }
    const snapshot = canvasRef.current.toDataURL('image/jpeg', 0.92);
    setDrawingHistory(prev => {
      const next = [...prev, snapshot];
      return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
    });
  };

  const undoDrawing = () => {
    if (drawingHistory.length <= 1) return;
    const newHist = drawingHistory.slice(0, -1);
    setDrawingHistory(newHist);
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0);
    };
    img.src = newHist[newHist.length - 1];
  };

  const saveMarkedPhoto = () => {
    setPhoto(canvasRef.current.toDataURL('image/jpeg', PHOTO_QUALITY));
    setPhotoDirty(true);
    setIsMarking(false);
  };

  /* ---------------- CRUD ---------------- */
  const resetForm = () => {
    setEditingItem(null); setPhoto(null); setPhotoDirty(false);
    setDescription(''); setDiscipline('');
    setFormProject(''); setFormStage(''); setFormLocation('');
    setLoadingPhoto(false);
    setNewId(null);
    clearDraft();
  };

  const handleNewItem = () => {
    resetForm();
    setNewId(newItemId());
    setFormProject(selectedProject?.id || '');
    setFormStage(selectedStage?.id || '');
    setFormLocation(selectedLocation || '');
    setView('form');
  };

  const editItem = async (item) => {
    setEditingItem(item);
    setPhotoDirty(false);
    setDescription(item.description || '');
    setDiscipline(item.discipline || '');
    setFormProject(item.projectId !== 'NO_PROJECT' ? item.projectId : '');
    setFormStage(item.stageId !== 'NO_STAGE' ? item.stageId : '');
    setFormLocation(item.locationId !== 'Geral' ? item.locationId : '');
    setPhoto(null);
    setView('form');
    await loadPhotoIntoForm(item);
  };

  const loadPhotoIntoForm = async (item) => {
    setLoadingPhoto(true);
    try {
      const full = await loadFullPhoto(item);
      setPhoto(full);
    } catch (e) {
      console.warn('Não foi possível carregar a foto do item.', e);
    } finally {
      setLoadingPhoto(false);
    }
  };

  const restoreDraft = async (draft) => {
    let original = null;
    if (draft.editingId) {
      try {
        const snap = await getDoc(doc(db, collectionPath, draft.editingId));
        if (!snap.exists()) {
          alert('O item que estava sendo editado foi excluído. Se salvar, ele será criado como um novo registro.');
        } else {
          original = { id: snap.id, ...snap.data() };
        }
      } catch (e) {
        return alert('Não foi possível abrir o item original agora. Tente retomar quando a internet voltar.');
      }
    }
    const dirty = draft.photoDirty === undefined ? !!draft.photo : draft.photoDirty;
    setEditingItem(original);
    setNewId(original ? null : (draft.newId || newItemId()));
    setFormProject(draft.formProject || '');
    setFormStage(draft.formStage || '');
    setFormLocation(draft.formLocation || '');
    setDescription(draft.description || '');
    setDiscipline(draft.discipline || '');
    setPhoto(draft.photo || null);
    setPhotoDirty(dirty);
    setPendingDraft(null);
    setView('form');
    if (original && !dirty && !draft.photo) await loadPhotoIntoForm(original);
  };

  const discardDraft = () => {
    clearDraft();
    setPendingDraft(null);
  };

  const saveItem = async () => {
    if (!photo || !description || !discipline || !formProject || !formStage || !formLocation) {
      return alert('Preencha todos os campos e selecione a obra/etapa/local.');
    }
    if (savingRef.current) return;   // toque duplo no botão
    savingRef.current = true;
    setSaving(true);

    const itemId = editingItem ? editingItem.id : (newId || newItemId());
    const draftBackup = {
      formProject, formStage, formLocation, description, discipline, photo, photoDirty,
      editingId: editingItem ? editingItem.id : null, newId: editingItem ? null : itemId
    };
    try {
      const changedPhoto = photoDirty || !editingItem;
      const now = new Date().toISOString();
      const itemRef = doc(db, collectionPath, itemId);
      const batch = writeBatch(db);   // item e foto entram juntos, ou nenhum dos dois
      let thumb = null;
      if (changedPhoto) {
        const fullPhoto = await fitDocumentLimit(photo);
        thumb = await resizeToDataUrl(fullPhoto, THUMB_MAX, THUMB_QUALITY);
        batch.set(doc(db, photosPath, itemId), editingItem
          ? { photoUrl: fullPhoto, updatedAt: now }
          : { photoUrl: fullPhoto, createdAt: now });
      }

      if (editingItem) {
        const payload = {
          description, discipline,
          projectId: formProject, stageId: formStage, locationId: formLocation,
          updatedAt: now, updatedBy: userEmail
        };
        if (changedPhoto) {
          payload.thumbUrl = thumb;
          payload.photoUrl = deleteField();   // some do registro leve
        }
        batch.update(itemRef, payload);
      } else {
        batch.set(itemRef, {
          projectId: formProject, stageId: formStage, locationId: formLocation,
          description, discipline,
          thumbUrl: thumb,
          createdAt: now,
          authorEmail: userEmail,
          managerApproved: false,
          partnerFixed: false
        });
      }

      // Não espera a internet: basta estar gravado no aparelho. O envio
      // continua em segundo plano e, se o servidor recusar, o rascunho volta.
      let movedOn = false;
      const sent = batch.commit();
      sent.catch((e) => {
        if (!movedOn) return;
        writeDraft(draftBackup);
        setPendingDraft(draftBackup);
        alert('O servidor recusou um registro: ' + e.message + '\n\nEle voltou como rascunho para você tentar de novo.');
      });
      await Promise.race([sent, getDocFromCache(itemRef)]);
      movedOn = true;

      resetForm();
      setView('list');
    } catch (e) {
      alert('Erro ao guardar item: ' + e.message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const deleteItem = (item) => {
    if (!window.confirm('Apagar permanentemente?')) return;
    const batch = writeBatch(db);
    batch.delete(doc(db, collectionPath, item.id));
    batch.delete(doc(db, photosPath, item.id));
    batch.commit().catch(e => alert('Erro ao apagar: ' + e.message));
  };

  const togglePartnerFixed = (item) => {
    if (item.managerApproved) return;
    const next = !item.partnerFixed;
    updateDoc(doc(db, collectionPath, item.id), {
      partnerFixed: next,
      partnerFixedAt: next ? new Date().toISOString() : null,
      partnerFixedBy: next ? userEmail : null
    }).catch(e => alert('Erro ao atualizar: ' + e.message));
  };

  const toggleManagerApproved = (item) => {
    if (role !== 'manager') return;
    const next = !item.managerApproved;
    updateDoc(doc(db, collectionPath, item.id), {
      managerApproved: next,
      managerApprovedAt: next ? new Date().toISOString() : null,
      managerApprovedBy: next ? userEmail : null
    }).catch(e => alert('Erro ao atualizar: ' + e.message));
  };

  /* ---------------- Exclusão em cascata ---------------- */
  const deleteDocsInChunks = async (refs) => {
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(db);
      refs.slice(i, i + 400).forEach(r => batch.delete(r));
      await batch.commit();
    }
  };

  const deleteProjectCascade = async (project) => {
    if (!requireOnline()) return;
    if (!window.confirm(
      `Excluir a obra "${project.name}"?\n\nIsto apaga também todas as etapas, locais e vistorias dela. Esta ação não pode ser desfeita.`
    )) return;
    try {
      const [itemsSnap, stagesSnap, locsSnap] = await Promise.all([
        getDocsFresh(query(collection(db, collectionPath), where('projectId', '==', project.id))),
        getDocsFresh(query(collection(db, 'custom_stages'), where('projectId', '==', project.id))),
        getDocsFresh(query(collection(db, 'custom_locations'), where('projectId', '==', project.id)))
      ]);
      const refs = [
        ...itemsSnap.docs.map(d => d.ref),
        ...itemsSnap.docs.map(d => doc(db, photosPath, d.id)),
        ...stagesSnap.docs.map(d => d.ref),
        ...locsSnap.docs.map(d => d.ref),
        doc(db, 'custom_projects', project.id),
        doc(db, 'project_access', project.id)
      ];
      await deleteDocsInChunks(refs);
      if (selectedProjectId === project.id) {
        setSelectedProject(null); setSelectedStage(null); setSelectedLocation(null);
      }
    } catch (e) {
      alert('Erro ao excluir a obra: ' + e.message);
    }
  };

  const deleteStageCascade = async (stage) => {
    if (!requireOnline()) return;
    if (!window.confirm(`Excluir a etapa "${stage.name}"?\n\nIsto apaga também os locais e as vistorias dela.`)) return;
    try {
      const [itemsSnap, locsSnap] = await Promise.all([
        getDocsFresh(query(collection(db, collectionPath), where('stageId', '==', stage.id))),
        getDocsFresh(query(collection(db, 'custom_locations'), where('stageId', '==', stage.id)))
      ]);
      const refs = [
        ...itemsSnap.docs.map(d => d.ref),
        ...itemsSnap.docs.map(d => doc(db, photosPath, d.id)),
        ...locsSnap.docs.map(d => d.ref),
        doc(db, 'custom_stages', stage.id)
      ];
      await deleteDocsInChunks(refs);
      if (selectedStageId === stage.id) { setSelectedStage(null); setSelectedLocation(null); }
    } catch (e) {
      alert('Erro ao excluir a etapa: ' + e.message);
    }
  };

  /* ---------------- Renomear, excluir local e arquivar ----------------
   * Essas ações mexem em muitos registros de uma vez, por isso só rodam
   * com internet e leem a lista completa direto do servidor. */
  const requireOnline = () => {
    if (navigator.onLine !== false) return true;
    alert('Esta ação precisa de internet. Tente de novo quando a conexão voltar.');
    return false;
  };

  const askName = (label, current) => {
    const name = window.prompt(label, current);
    if (!name || !name.trim() || name.trim() === current) return null;
    return name.trim();
  };

  const renameProject = async (project) => {
    const name = askName('Novo nome da obra:', project.name);
    if (!name || !requireOnline()) return;
    if (ALL_PROJECTS.some(p => p.id !== project.id && sameName(p.name, name))) return alert('Já existe uma obra com esse nome.');
    try { await setDoc(doc(db, 'custom_projects', project.id), { name }, { merge: true }); }
    catch (e) { alert('Erro ao renomear a obra: ' + e.message); }
  };

  const renameStage = async (stage) => {
    const name = askName('Novo nome da etapa:', stage.name);
    if (!name || !requireOnline()) return;
    if (getStages(selectedProject.id).some(s => s.id !== stage.id && sameName(s.name, name))) return alert('Já existe uma etapa com esse nome nesta obra.');
    try { await setDoc(doc(db, 'custom_stages', stage.id), { projectId: selectedProject.id, name }, { merge: true }); }
    catch (e) { alert('Erro ao renomear a etapa: ' + e.message); }
  };

  const itemsOfLocation = async (stage, name) => {
    const snap = await getDocsFresh(query(collection(db, collectionPath), where('stageId', '==', stage.id)));
    return snap.docs.filter(d => d.data().locationId === name);
  };

  // As vistorias guardam o nome do local, então o novo nome vai para todas.
  const renameLocation = async (stage, oldName) => {
    const name = askName('Novo nome do local:', oldName);
    if (!name || !requireOnline()) return;
    if (getLocations(stage).some(l => l !== oldName && sameName(l, name))) return alert('Já existe um local com esse nome nesta etapa.');
    setBusy('Renomeando local...');
    try {
      const refs = (await itemsOfLocation(stage, oldName)).map(d => d.ref);
      for (let i = 0; i < refs.length; i += 400) {
        const batch = writeBatch(db);
        refs.slice(i, i + 400).forEach(ref => batch.update(ref, { locationId: name }));
        await batch.commit();
      }
      // O cadastro muda por último: se algo falhar antes, basta repetir.
      const batch = writeBatch(db);
      const registered = customLocations.filter(l => l.stageId === stage.id && l.name === oldName);
      registered.forEach(l => batch.update(doc(db, 'custom_locations', l.id), { name }));
      if ((stage.locations || []).includes(oldName)) {
        batch.set(doc(db, 'custom_stages', stage.id), {
          projectId: selectedProject.id, name: stage.name, hiddenLocations: arrayUnion(oldName)
        }, { merge: true });
        if (registered.length === 0) {
          batch.set(doc(collection(db, 'custom_locations')), { projectId: selectedProject.id, stageId: stage.id, name });
        }
      }
      await batch.commit();
    } catch (e) {
      alert('Erro ao renomear o local: ' + e.message);
    } finally { setBusy(''); }
  };

  const deleteLocation = async (stage, name) => {
    if (!requireOnline()) return;
    setBusy('Verificando vistorias do local...');
    try {
      const found = await itemsOfLocation(stage, name);
      setBusy('');
      const detail = found.length === 0
        ? 'Não há vistorias neste local.'
        : `ATENÇÃO: isto apaga também ${found.length} vistoria(s) com foto. Se o problema é só o nome, use o lápis para renomear.`;
      if (!window.confirm(`Excluir o local "${name}"?\n\n${detail}\n\nEsta ação não pode ser desfeita.`)) return;
      setBusy('Excluindo local...');
      await deleteDocsInChunks(found.flatMap(d => [d.ref, doc(db, photosPath, d.id)]));
      const batch = writeBatch(db);
      customLocations.filter(l => l.stageId === stage.id && l.name === name)
        .forEach(l => batch.delete(doc(db, 'custom_locations', l.id)));
      if ((stage.locations || []).includes(name)) {
        batch.set(doc(db, 'custom_stages', stage.id), {
          projectId: selectedProject.id, name: stage.name, hiddenLocations: arrayUnion(name)
        }, { merge: true });
      }
      await batch.commit();
    } catch (e) {
      alert('Erro ao excluir o local: ' + e.message);
    } finally { setBusy(''); }
  };

  const setProjectArchived = async (project, archived) => {
    if (!requireOnline()) return;
    if (archived) {
      const pending = items.filter(i => i.projectId === project.id && !i.managerApproved).length;
      if (!window.confirm(
        `Arquivar a obra "${project.name}"?\n\n`
        + (pending > 0 ? `Ela ainda tem ${pending} item(ns) pendente(s).\n\n` : '')
        + 'Ela sai das listas e do acesso dos fornecedores. Nada é apagado: vistorias, fotos e PDF continuam em Obras arquivadas, e dá para reativar quando quiser.'
      )) return;
    }
    try {
      await setDoc(doc(db, 'custom_projects', project.id), {
        name: project.name, archived,
        archivedAt: archived ? new Date().toISOString() : null,
        archivedBy: archived ? userEmail : null
      }, { merge: true });
      setEditMode(false);
    } catch (e) { alert('Erro ao arquivar: ' + e.message); }
  };

  const handleLogout = () => {
    const waiting = items.filter(i => i.pendingSync).length;
    if (waiting > 0 && !window.confirm(
      `Ainda há ${waiting} registro(s) que não subiram para o servidor. Eles só sobem quando você entrar de novo neste aparelho com o mesmo e-mail.\n\nSair mesmo assim?`
    )) return;
    signOut(auth);
  };

  /* ---------------- Otimização das vistorias antigas ----------------
   * Tira a foto de dentro do registro e deixa só a miniatura. Roda em
   * blocos pequenos, é interrompível e pode ser repetida sem risco:
   * cada passagem só toca no que ainda não foi convertido. */
  const runPhotoMigration = async () => {
    if (role !== 'manager') return;
    if (!window.confirm(
      'Otimizar as fotos das vistorias antigas?\n\nO app vai passar por todos os registros, guardar a foto em um documento separado e deixar só uma miniatura na listagem. Isso deixa o app muito mais leve no celular.\n\nPode ser interrompido e retomado a qualquer momento. Recomendado fazer pelo computador.'
    )) return;

    setMigration({ done: 0, converted: 0, running: true });
    let cursor = null;
    let seen = 0;
    let converted = 0;

    try {
      for (;;) {
        const parts = [collection(db, collectionPath), orderBy(documentId()), limit(MIGRATION_CHUNK)];
        if (cursor) parts.push(startAfter(cursor));
        const snap = await getDocsFresh(query(...parts));
        if (snap.empty) break;
        cursor = snap.docs[snap.docs.length - 1];

        for (const d of snap.docs) {
          seen++;
          const data = d.data();
          if (!isDataUrl(data.photoUrl)) continue;   // já convertido
          const thumb = await resizeToDataUrl(data.photoUrl, THUMB_MAX, THUMB_QUALITY);
          const batch = writeBatch(db);
          batch.set(doc(db, photosPath, d.id), {
            photoUrl: data.photoUrl, migratedAt: new Date().toISOString()
          });
          batch.update(d.ref, { thumbUrl: thumb, photoUrl: deleteField() });
          await batch.commit();
          converted++;
          setMigration({ done: seen, converted, running: true });
        }
        setMigration({ done: seen, converted, running: true });
        if (snap.size < MIGRATION_CHUNK) break;
      }
      setMigration({ done: seen, converted, running: false });
    } catch (e) {
      setMigration({ done: seen, converted, running: false, error: e.message });
    }
  };

  /* ---------------- Login ---------------- */
  const handleLogin = async (e) => {
    e.preventDefault();
    try { await signInWithEmailAndPassword(auth, loginEmail.trim(), loginPassword); }
    catch (err) { alert('Credenciais inválidas.'); }
  };

  const splash = (message) => (
    <div className="splash">
      <div className="splash-inner">
        <img className="splash-logo" src={LOGO_URL} alt="Deville"
          onError={(e) => { e.currentTarget.style.display = 'none'; }} />
        <h1 className="splash-title">Vistoria<span>PRO</span></h1>
        <p className="splash-sub">Gestão de Checklists Deville</p>
        <div className="splash-bar"><i /></div>
        <p className="splash-status">{message}</p>
      </div>
      <p className="splash-credit">Desenvolvido por PHRM</p>
    </div>
  );

  if (loadingAuth) return splash('Conectando...');

  if (!user) return (
    <div className="login-container">
      <div className="login-card fade-in">
        <div className="login-icon"><Building2 size={48} /></div>
        <h1 className="login-title">Vistoria<span>PRO</span></h1>
        <p className="login-subtitle">Gestão de Checklists Deville</p>
        <form className="login-form" onSubmit={handleLogin}>
          <input type="email" placeholder="E-mail" className="login-input" value={loginEmail} onChange={e => setLoginEmail(e.target.value)} required />
          <input type="password" placeholder="Senha" className="login-input" value={loginPassword} onChange={e => setLoginPassword(e.target.value)} required />
          <button type="submit" className="btn-primary" style={{ marginTop: '10px' }}>Entrar no Sistema</button>
        </form>
      </div>
    </div>
  );

  if (!booted) {
    return splash(slowBoot ? 'Conexão lenta. Ainda carregando as vistorias...' : 'Carregando vistorias...');
  }

  /* ---------------- Telas ---------------- */
  const renderSettings = () => (
    <div className="page-container fade-in">
      <h2 className="section-title">Configurações de Acesso</h2>
      <p className="text-muted mb-0" style={{ fontSize: '14px' }}>Selecione uma obra para adicionar os fornecedores autorizados.</p>
      <div className="form-group" style={{ marginTop: '16px' }}>
        <select className="form-input" value={configProject?.id || ''} onChange={(e) => setConfigProject(ACTIVE_PROJECTS.find(p => p.id === e.target.value) || null)}>
          <option value="">Selecione a Obra...</option>
          {ACTIVE_PROJECTS.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </div>
      {configProject && (
        <div className="settings-card">
          <h3 className="settings-card-title">Fornecedores: {configProject.name}</h3>
          <div style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
            <input type="email" placeholder="E-mail do fornecedor" className="form-input"
              style={{ flex: 1, padding: '10px' }}
              value={newPartnerEmail} onChange={(e) => setNewPartnerEmail(e.target.value)} />
            <button className="btn-primary btn-inline" onClick={async () => {
              const email = newPartnerEmail.toLowerCase().trim();
              if (!email) return;
              const currentList = projectAccess[configProject.id] || [];
              if (currentList.includes(email)) { setNewPartnerEmail(''); return; }
              try {
                await setDoc(doc(db, 'project_access', configProject.id), { authorizedEmails: [...currentList, email] });
                setNewPartnerEmail('');
              } catch (e) { alert('Erro ao adicionar: ' + e.message); }
            }}>Adicionar</button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {(projectAccess[configProject.id] || []).length === 0
              ? <p className="text-muted" style={{ fontSize: '14px' }}>Nenhum fornecedor cadastrado.</p>
              : (projectAccess[configProject.id] || []).map(email => (
                <div key={email} className="access-row">
                  <span style={{ fontSize: '14px', fontWeight: 600 }}>{email}</span>
                  <button onClick={async () => {
                    try {
                      await setDoc(doc(db, 'project_access', configProject.id), {
                        authorizedEmails: projectAccess[configProject.id].filter(e => e !== email)
                      });
                    } catch (e) { alert('Erro ao remover: ' + e.message); }
                  }} className="btn-delete"><X size={18} /></button>
                </div>
              ))
            }
          </div>
        </div>
      )}

      <div className="settings-card">
        <h3 className="settings-card-title">Manutenção</h3>
        <p className="text-muted" style={{ fontSize: '13px', marginBottom: '14px' }}>
          Tira as fotos de dentro dos registros de vistoria e deixa só uma miniatura na
          listagem. É o que faz o app deixar de travar em obras com muitos itens.
          Pode interromper e retomar quando quiser.
        </p>
        <button className="btn-primary" onClick={runPhotoMigration} disabled={migration?.running}>
          {migration?.running ? 'Otimizando...' : 'Otimizar fotos antigas'}
        </button>
        {migration && (
          <p className="text-muted" style={{ fontSize: '13px', marginTop: '12px' }}>
            {migration.error
              ? `Interrompido: ${migration.error}`
              : `${migration.done} registros verificados · ${migration.converted} otimizados${migration.running ? '...' : '. Concluído.'}`}
          </p>
        )}
      </div>
    </div>
  );

  const toggleDiscipline = (d) => {
    setPickedDisciplines(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d]);
  };

  const renderList = () => {
    const allowedIds = visibleProjects.map(p => p.id);
    let filteredItems = role === 'manager' ? items : items.filter(i => allowedIds.includes(i.projectId));

    if (selectedProject) filteredItems = filteredItems.filter(i => i.projectId === selectedProject.id);
    if (selectedStage) filteredItems = filteredItems.filter(i => i.stageId === selectedStage.id);
    if (selectedLocation) filteredItems = filteredItems.filter(i => i.locationId === selectedLocation);
    if (statusFilter === 'pending') filteredItems = filteredItems.filter(i => !i.managerApproved);
    if (statusFilter === 'completed') filteredItems = filteredItems.filter(i => i.managerApproved);
    if (pickedDisciplines.length > 0) filteredItems = filteredItems.filter(i => pickedDisciplines.includes(i.discipline));

    const availableStages = selectedProject ? getStages(selectedProject.id) : [];
    const availableLocations = getLocations(selectedStage && (availableStages.find(s => s.id === selectedStage.id) || selectedStage));

    const doneCount = filteredItems.filter(i => i.managerApproved).length;
    const shownItems = filteredItems.slice(0, visibleCount);
    const remaining = filteredItems.length - shownItems.length;

    const handlePrint = () => {
      if (filteredItems.length > PRINT_WARN_AT && !window.confirm(
        `Este relatório tem ${filteredItems.length} itens. Montar tudo de uma vez pode travar o celular.\n\nRecomendado: filtre por local, etapa ou disciplina antes de gerar o PDF.\n\nDeseja continuar mesmo assim?`
      )) return;
      if (remaining > 0) {
        setVisibleCount(filteredItems.length);
        window.setTimeout(() => window.print(), 500);
      } else {
        window.print();
      }
    };

    return (
      <div className="page-container fade-in">
        <div className="hide-screen print-header">
          <h1>VistoriaPRO — Relatório de Vistoria</h1>
          <p>
            <strong>Obra:</strong> {selectedProject?.name || 'Todas as obras'} &nbsp;·&nbsp;
            <strong>Etapa:</strong> {selectedStage?.name || 'Todas'} &nbsp;·&nbsp;
            <strong>Local:</strong> {selectedLocation || 'Todos'}
          </p>
          <p>
            <strong>Disciplinas:</strong>{' '}
            {pickedDisciplines.length > 0 ? pickedDisciplines.join(', ') : 'Todas'}
          </p>
          <p>
            <strong>Emitido em:</strong> {new Date().toLocaleString('pt-BR')} &nbsp;·&nbsp;
            <strong>Itens:</strong> {filteredItems.length} &nbsp;·&nbsp;
            <strong>Concluídos:</strong> {doneCount} &nbsp;·&nbsp;
            <strong>Pendentes:</strong> {filteredItems.length - doneCount}
          </p>
        </div>

        <div className="hide-print list-header" style={{ marginBottom: '8px' }}>
          <h2 className="section-title mb-0">{selectedLocation ? `Itens: ${selectedLocation}` : 'Checklist Geral'}</h2>
          <button onClick={handlePrint} className="btn-secondary"><Printer size={16} /> PDF</button>
        </div>

        {readOnly && (
          <div className="role-warning hide-print">
            <strong>Obra arquivada.</strong> Aberta só para consulta e PDF.
          </div>
        )}

        <div className="filter-panel hide-print">
          <div className="filter-title"><Filter size={16} /> Buscar Vistorias</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {!drillMode && (
              <>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <select style={{ flex: 1 }} value={selectedProject?.id || 'all'} onChange={e => {
                    const p = ALL_PROJECTS.find(x => x.id === e.target.value);
                    setSelectedProject(p || null); setSelectedStage(null); setSelectedLocation(null);
                  }}>
                    <option value="all">Todas as Obras</option>
                    {readOnly && <option value={selectedProject.id}>{selectedProject.name} (arquivada)</option>}
                    {visibleProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <select style={{ flex: 1 }} value={selectedStage?.id || 'all'} onChange={e => {
                    const s = availableStages.find(x => x.id === e.target.value);
                    setSelectedStage(s || null); setSelectedLocation(null);
                  }} disabled={!selectedProject}>
                    <option value="all">Todas as Etapas</option>
                    {availableStages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>

                <select
                  value={selectedLocation || 'all'}
                  onChange={e => setSelectedLocation(e.target.value === 'all' ? null : e.target.value)}
                  disabled={!selectedStage}
                >
                  <option value="all">
                    {selectedStage ? 'Todos os Locais' : 'Todos os Locais (escolha a etapa primeiro)'}
                  </option>
                  {availableLocations.map(l => <option key={l} value={l}>{l}</option>)}
                </select>
              </>
            )}

            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
              <option value="all">Todos os Status</option>
              <option value="pending">Em Andamento</option>
              <option value="completed">Concluídos</option>
            </select>

            <div>
              <div className="filter-subtitle">
                Disciplinas
                <span>{pickedDisciplines.length === 0 ? 'todas' : `${pickedDisciplines.length} selecionada${pickedDisciplines.length > 1 ? 's' : ''}`}</span>
              </div>
              <div className="chip-row">
                <button
                  type="button"
                  className={`chip-toggle ${pickedDisciplines.length === 0 ? 'on' : ''}`}
                  onClick={() => setPickedDisciplines([])}
                >Todas</button>
                {DISCIPLINES.map(d => (
                  <button
                    key={d}
                    type="button"
                    className={`chip-toggle ${pickedDisciplines.includes(d) ? 'on' : ''}`}
                    onClick={() => toggleDiscipline(d)}
                  >{d}</button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="checklist">
          {loadingItems && items.length === 0
            ? <p className="empty-state">Carregando vistorias...</p>
            : filteredItems.length === 0
              ? <p className="empty-state">Nenhum registro encontrado.</p>
              : shownItems.map(item => (
                <div key={item.id} className={`checklist-item ${item.managerApproved ? 'approved' : ''}`}>
                  <button className="item-thumbnail" onClick={() => openPhoto(item)} title="Ampliar foto">
                    {(item.thumbUrl || item.photoUrl)
                      ? <img src={item.thumbUrl || item.photoUrl} alt="Vistoria" loading="lazy" decoding="async" />
                      : <ImageIcon size={24} color="#94a3b8" />}
                  </button>
                  <div className="item-content">
                    <div className="item-header-row">
                      <span className="tag-discipline">{item.discipline}</span>
                      {role === 'manager' && !item.managerApproved && !readOnly && (
                        <div className="item-actions-top hide-print">
                          <button onClick={() => editItem(item)} className="btn-edit"><Pencil size={16} /></button>
                          <button onClick={() => deleteItem(item)} className="btn-delete"><Trash2 size={16} /></button>
                        </div>
                      )}
                    </div>
                    <p className="item-desc">{item.description}</p>
                    {item.pendingSync && (
                      <p className="item-sync hide-print"><UploadCloud size={13} /> Salvo no aparelho, aguardando envio</p>
                    )}

                    {!selectedLocation && (
                      <p className="item-meta">
                        <strong>Obra:</strong> {ALL_PROJECTS.find(p => p.id === item.projectId)?.name || 'N/A'}<br />
                        <strong>Local:</strong> {item.locationId}
                      </p>
                    )}

                    <span className={`hide-screen print-status ${item.managerApproved ? 'ok' : 'pend'}`}>
                      {item.managerApproved ? 'CONCLUÍDO' : (item.partnerFixed ? 'AGUARDANDO APROVAÇÃO DO GERENTE' : 'PENDENTE')}
                    </span>

                    <div className="item-status-row hide-print">
                      <button onClick={() => togglePartnerFixed(item)} disabled={item.managerApproved || readOnly}
                        className={`check-btn ${item.partnerFixed ? 'checked-partner' : ''}`}>
                        {item.partnerFixed ? <CheckCircle size={16} /> : <Circle size={16} />} Parceiro
                      </button>
                      <button onClick={() => toggleManagerApproved(item)} disabled={role !== 'manager' || readOnly}
                        className={`check-btn ${item.managerApproved ? 'checked-manager' : ''}`}>
                        {item.managerApproved ? <CheckCircle size={16} /> : <Circle size={16} />} OK Gerente
                      </button>
                    </div>
                  </div>
                </div>
              ))
          }
        </div>

        {remaining > 0 && (
          <button className="btn-load-more hide-print" onClick={() => setVisibleCount(c => c + PAGE_SIZE)}>
            Mostrar mais {Math.min(PAGE_SIZE, remaining)}
            <span> · restam {remaining}</span>
          </button>
        )}
      </div>
    );
  };

  const handleBack = () => {
    setEditMode(false);
    if (view === 'archived') { setView('projects'); return; }
    if (view === 'form') setView('list');
    else if (view === 'list' && drillMode && selectedLocation) { setSelectedLocation(null); setView('locations'); }
    else if (view === 'list') setView('projects');
    else if (view === 'locations') { setSelectedStage(null); setView('stages'); }
    else if (view === 'stages') { setSelectedProject(null); setView('projects'); }
    else if (view === 'settings') setView('dashboard');
  };

  const goTo = (nextView) => {
    setEditMode(false);
    setView(nextView);
    setDrillMode(false);
    setSelectedProject(null); setSelectedStage(null); setSelectedLocation(null);
  };

  // Versão atual da etapa aberta (o cadastro pode ter mudado depois do clique).
  const liveStage = selectedStage && (getStages(selectedProject?.id).find(s => s.id === selectedStage.id) || selectedStage);
  const waitingSync = items.filter(i => i.pendingSync).length;
  const editToggle = role === 'manager' && !readOnly && (
    <button className="btn-secondary" onClick={() => setEditMode(m => !m)}>
      {editMode ? 'Concluir' : <><Pencil size={14} /> Editar</>}
    </button>
  );
  const approvedCount = items.filter(i => i.managerApproved).length;

  return (
    <div className="app-layout">
      {lightbox && (
        <div className="lightbox" onClick={() => setLightbox(null)}>
          <button className="lightbox-close"><X size={24} /></button>
          {lightbox.loading && <p className="lightbox-msg">Carregando foto...</p>}
          {lightbox.error && <p className="lightbox-msg">Não foi possível carregar a foto.</p>}
          {lightbox.url && <img src={lightbox.url} alt="Foto da vistoria" />}
        </div>
      )}

      {cameraOn && (
        <div className="camera-modal">
          <div className="camera-header">
            <button onClick={() => { setCameraOn(false); setCameraError(''); }} className="btn-secondary" style={{ background: 'transparent', color: 'white' }}>
              <ArrowLeft size={18} /> Voltar
            </button>
            <span className="camera-hint">Câmera do app</span>
          </div>

          <div className="camera-stage">
            <video ref={videoRef} playsInline muted autoPlay />
            {cameraError && <p className="camera-error">{cameraError}</p>}
          </div>

          <div className="camera-tools">
            <button className="camera-alt" onClick={() => galleryInputRef.current && galleryInputRef.current.click()}>
              <ImageIcon size={22} /><span>Galeria</span>
            </button>
            <button className="camera-shutter" onClick={shootPhoto} disabled={!!cameraError} aria-label="Tirar foto" />
            <button className="camera-alt" onClick={() => systemCameraInputRef.current && systemCameraInputRef.current.click()}>
              <Camera size={22} /><span>Câmera do celular</span>
            </button>
          </div>
        </div>
      )}

      {isMarking && (
        <div className="markup-modal">
          <div className="markup-header">
            <button onClick={() => setIsMarking(false)} className="btn-secondary" style={{ background: 'transparent', color: 'white' }}>
              <ArrowLeft size={18} /> Voltar
            </button>
            <button onClick={saveMarkedPhoto} className="btn-primary btn-inline">Salvar Marcação</button>
          </div>
          <div className="canvas-container">
            <canvas ref={canvasRef}
              onMouseDown={startDrawing} onMouseMove={draw} onMouseUp={stopDrawing} onMouseLeave={stopDrawing}
              onTouchStart={startDrawing} onTouchMove={draw} onTouchEnd={stopDrawing} onTouchCancel={stopDrawing} />
          </div>
          <div className="markup-tools">
            <div className="tool-group">
              <button className={`tool-btn ${drawMode === 'pencil' ? 'active' : ''}`} onClick={() => setDrawMode('pencil')}><Pencil size={20} /></button>
              <button className={`tool-btn ${drawMode === 'arrow' ? 'active' : ''}`} onClick={() => setDrawMode('arrow')}><MousePointer2 size={20} /></button>
              <button className={`tool-btn ${drawMode === 'circle' ? 'active' : ''}`} onClick={() => setDrawMode('circle')}><Circle size={20} /></button>
            </div>
            <div className="tool-group">
              {COLORS.map(c => (
                <button key={c} className={`color-btn ${color === c ? 'active' : ''}`} style={{ backgroundColor: c }} onClick={() => setColor(c)} />
              ))}
            </div>
            <button onClick={undoDrawing} disabled={drawingHistory.length <= 1} className="tool-btn"><Undo size={20} /></button>
          </div>
        </div>
      )}

      {/* inputs de arquivo: ficam fora da câmera para continuarem válidos */}
      <input ref={galleryInputRef} type="file" accept="image/*" onChange={handleFilePicked} style={{ display: 'none' }} />
      <input ref={systemCameraInputRef} type="file" accept="image/*" capture="environment" onChange={handleFilePicked} style={{ display: 'none' }} />

      <header className="app-header hide-print">
        <div className="header-left">
          {view !== 'dashboard' && view !== 'projects' && !(view === 'list' && !drillMode) && !isMarking && (
            <button onClick={handleBack} className="back-btn"><ArrowLeft size={20} /></button>
          )}
          <h1 className="app-title">Vistoria<span>PRO</span></h1>
        </div>
        <div className="header-right">
          <div className="user-info">
            <span className="user-email" title={user.email}>{user.email.split('@')[0]}</span>
            <span className={`user-badge ${role === 'manager' ? 'badge-manager' : 'badge-partner'}`}>
              {role === 'manager' ? 'Gerente' : 'Parceiro'}
            </span>
          </div>
          <button onClick={handleLogout} className="btn-logout" title="Sair"><LogOut size={20} /></button>
        </div>
      </header>

      {!online && (
        <div className="net-bar hide-print">
          <WifiOff size={16} />
          <span>Sem internet. Pode continuar: os registros ficam salvos no aparelho e sobem quando a conexão voltar.</span>
        </div>
      )}
      {online && waitingSync > 0 && (
        <div className="net-bar sending hide-print">
          <UploadCloud size={16} />
          <span>Enviando {waitingSync} registro{waitingSync > 1 ? 's' : ''}. Mantenha o app aberto até terminar.</span>
        </div>
      )}
      {busy && <div className="busy-cover"><p>{busy}</p></div>}

      {pendingDraft && view !== 'form' && (
        <div className="draft-bar hide-print">
          <div className="draft-text">
            <RotateCcw size={16} />
            <span>Você tinha um registro em andamento{pendingDraft.formLocation ? ` em ${pendingDraft.formLocation}` : ''}.</span>
          </div>
          <div className="draft-actions">
            <button onClick={() => restoreDraft(pendingDraft)}>Retomar</button>
            <button className="ghost" onClick={discardDraft}>Descartar</button>
          </div>
        </div>
      )}

      <main className="app-main">
        {view === 'dashboard' && (
          <div className="page-container fade-in">
            <h2 className="section-title">Painel de Resumo</h2>

            {(roleSource === 'fallback' || roleSource === 'error') && (
              <div className="role-warning">
                <strong>Perfil não confirmado no banco.</strong> O app está te tratando como gerente
                pela lista interna, mas não encontrou o documento <code>{userEmail}</code> na coleção
                <code>roles</code>. Enquanto isso, aprovar e excluir vão falhar.
              </div>
            )}

            <div className="stats-grid">
              <div className="stat-card">
                <span className="stat-value">{items.length}</span>
                <span className="stat-label">Total Itens</span>
              </div>
              <div className="stat-card">
                <span className="stat-value text-green">{approvedCount}</span>
                <span className="stat-label">Concluídos</span>
              </div>
            </div>

            {role === 'manager' && ARCHIVED_PROJECTS.length > 0 && (
              <p className="text-muted" style={{ fontSize: '13px' }}>
                Números das obras ativas. As arquivadas ({ARCHIVED_PROJECTS.length}) não entram na conta.
              </p>
            )}

            {role !== 'manager' && visibleProjects.length === 0 && (
              <div className="role-warning">
                <strong>Nenhuma obra liberada para o seu acesso ainda.</strong> Peça ao gerente de
                obras para autorizar o e-mail <strong>{userEmail}</strong> na obra correspondente.
              </div>
            )}

            {role !== 'manager' && visibleProjects.length > 0 && (
              <p className="text-muted" style={{ fontSize: '13px' }}>
                Números referentes apenas às obras liberadas para o seu acesso.
              </p>
            )}
          </div>
        )}

        {view === 'projects' && (
          <div className="page-container fade-in">
            <div className="list-header"><h2 className="section-title">Selecione a Obra</h2>{editToggle}</div>
            <div className="list-group">
              {visibleProjects.map(p => {
                return (
                  <div key={p.id} className="list-item-wrapper">
                    <button className="list-item" onClick={() => { setSelectedProject(p); setView('stages'); }}>
                      <span className="icon-blue"><Building2 size={24} /></span> {p.name}
                    </button>
                    {editMode && (
                      <>
                        <button onClick={() => renameProject(p)} className="btn-tool-item" title="Renomear obra" aria-label="Renomear obra"><Pencil size={18} /></button>
                        <button onClick={() => setProjectArchived(p, true)} className="btn-tool-item" title="Arquivar obra" aria-label="Arquivar obra"><Archive size={18} /></button>
                        {!isBuiltInProject(p.id) && (
                          <button onClick={() => deleteProjectCascade(p)} className="btn-delete-item" title="Excluir obra" aria-label="Excluir obra"><Trash2 size={18} /></button>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
              {visibleProjects.length === 0 && <p className="empty-state">Nenhuma obra liberada para o seu acesso.</p>}
              {role === 'manager' && (
                <button className="list-item dashed" onClick={async () => {
                  const name = window.prompt('Nome da nova obra (Ex: DSPO - Fachada):');
                  if (name && name.trim()) {
                    try { await addDoc(collection(db, 'custom_projects'), { name: name.trim() }); }
                    catch (e) { alert('Erro ao criar obra: ' + e.message); }
                  }
                }}>
                  <span>+ Adicionar Nova Obra</span>
                </button>
              )}
              {role === 'manager' && ARCHIVED_PROJECTS.length > 0 && (
                <button className="list-item archived-link" onClick={() => { setEditMode(false); setView('archived'); }}>
                  <Archive size={20} /> Obras arquivadas ({ARCHIVED_PROJECTS.length})
                </button>
              )}
            </div>
          </div>
        )}

        {view === 'archived' && role === 'manager' && (
          <div className="page-container fade-in">
            <h2 className="section-title">Obras Arquivadas</h2>
            <div className="list-group">
              {ARCHIVED_PROJECTS.map(p => (
                <div key={p.id} className="list-item-wrapper">
                  <button className="list-item" onClick={() => {
                    setSelectedProject(p); setSelectedStage(null); setSelectedLocation(null);
                    setStatusFilter('all'); setPickedDisciplines([]);
                    setDrillMode(false); setView('list');
                  }}>
                    <Archive size={20} />
                    <span>{p.name}
                      {p.archivedAt && <small className="archived-date">Arquivada em {new Date(p.archivedAt).toLocaleDateString('pt-BR')}</small>}
                    </span>
                  </button>
                  <button onClick={() => setProjectArchived(p, false)} className="btn-tool-item wide">Reativar</button>
                </div>
              ))}
              {ARCHIVED_PROJECTS.length === 0 && <p className="empty-state">Nenhuma obra arquivada.</p>}
            </div>
          </div>
        )}

        {view === 'stages' && selectedProject && (
          <div className="page-container fade-in">
            <div className="list-header"><h2 className="section-title">{selectedProject.name} - Etapas</h2>{editToggle}</div>
            <div className="list-group">
              {getStages(selectedProject.id).map(s => {
                return (
                  <div key={s.id} className="list-item-wrapper">
                    <button className="list-item" onClick={() => { setSelectedStage(s); setView('locations'); }}>{s.name}</button>
                    {editMode && (
                      <>
                        <button onClick={() => renameStage(s)} className="btn-tool-item" title="Renomear etapa" aria-label="Renomear etapa"><Pencil size={18} /></button>
                        {!isBuiltInStage(s.id) && (
                          <button onClick={() => deleteStageCascade(s)} className="btn-delete-item" title="Excluir etapa" aria-label="Excluir etapa"><Trash2 size={18} /></button>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
              {role === 'manager' && (
                <button className="list-item dashed" onClick={async () => {
                  const name = window.prompt('Nome da nova etapa (Ex: Pavimento 1):');
                  if (name && name.trim()) {
                    try { await addDoc(collection(db, 'custom_stages'), { projectId: selectedProject.id, name: name.trim() }); }
                    catch (e) { alert('Erro ao criar etapa: ' + e.message); }
                  }
                }}>
                  <span>+ Adicionar Nova Etapa</span>
                </button>
              )}
            </div>
          </div>
        )}

        {view === 'locations' && selectedStage && (
          <div className="page-container fade-in">
            <div className="list-header"><h2 className="section-title">{selectedStage.name} - Locais</h2>{editToggle}</div>
            <div className="grid-locations">
              {getLocations(liveStage).map(l => (editMode ? (
                <div key={l} className="location-card editing">
                  <span>{l}</span>
                  <div className="location-tools">
                    <button onClick={() => renameLocation(liveStage, l)} aria-label={`Renomear ${l}`}><Pencil size={18} /></button>
                    <button onClick={() => deleteLocation(liveStage, l)} className="danger" aria-label={`Excluir ${l}`}><Trash2 size={18} /></button>
                  </div>
                </div>
              ) : (
                <button key={l} className="location-card" onClick={() => { setSelectedLocation(l); setDrillMode(true); setView('list'); }}>{l}</button>
              )))}
              {role === 'manager' && (
                <button className="location-card dashed" onClick={async () => {
                  const name = window.prompt('Nome do novo local (Ex: Quarto 101):');
                  if (name && name.trim()) {
                    if (getLocations(liveStage).some(l => sameName(l, name))) { alert('Já existe um local com esse nome nesta etapa.'); return; }
                    try {
                      await addDoc(collection(db, 'custom_locations'), {
                        projectId: selectedProject.id, stageId: selectedStage.id, name: name.trim()
                      });
                    } catch (e) { alert('Erro ao criar local: ' + e.message); }
                  }
                }}>
                  <span>+ Novo Local</span>
                </button>
              )}
            </div>
          </div>
        )}

        {view === 'list' && renderList()}
        {view === 'settings' && role === 'manager' && renderSettings()}

        {view === 'form' && !isMarking && (() => {
          const availableFormStages = formProject ? getStages(formProject) : [];
          const availableFormLocations = getLocations(availableFormStages.find(s => s.id === formStage));
          const formProjects = visibleProjects;

          return (
            <div className="page-container fade-in">
              <h2 className="section-title">{editingItem ? 'Editar Registro' : 'Novo Registro'}</h2>
              <div className="form-card">

                <div className="form-group" style={{ display: 'flex', gap: '8px' }}>
                  <div style={{ flex: 1 }}>
                    <label className="form-label">Obra</label>
                    <select className="form-input" value={formProject} onChange={e => { setFormProject(e.target.value); setFormStage(''); setFormLocation(''); }}>
                      <option value="">Selecione...</option>
                      {formProjects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                  </div>
                  <div style={{ flex: 1 }}>
                    <label className="form-label">Etapa</label>
                    <select className="form-input" value={formStage} onChange={e => { setFormStage(e.target.value); setFormLocation(''); }} disabled={!formProject}>
                      <option value="">Selecione...</option>
                      {availableFormStages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                    </select>
                  </div>
                </div>

                <div className="form-group">
                  <label className="form-label">Local / Apartamento</label>
                  <select className="form-input" value={formLocation} onChange={e => setFormLocation(e.target.value)} disabled={!formStage}>
                    <option value="">Selecione o Local...</option>
                    {availableFormLocations.map(l => <option key={l} value={l}>{l}</option>)}
                  </select>
                </div>

                <div className="form-group" style={{ marginTop: '16px' }}>
                  {loadingPhoto ? (
                    <div className="photo-upload-area"><div className="photo-placeholder"><span>Carregando foto...</span></div></div>
                  ) : photo ? (
                    <div className="photo-preview-wrapper">
                      <img src={photo} alt="Pré-visualização" />
                      <button onClick={() => setIsMarking(true)} className="btn-mark"><PaintBucket size={16} /> Marcar Foto</button>
                      <button onClick={() => { setPhoto(null); setPhotoDirty(true); }} className="btn-photo-remove"><X size={16} /></button>
                    </div>
                  ) : (
                    <button className="photo-upload-area" onClick={() => { setCameraError(''); setCameraOn(true); }}>
                      <div className="photo-placeholder"><Camera size={48} /><span>Tirar Foto ou Galeria</span></div>
                    </button>
                  )}
                </div>

                <div className="form-group">
                  <label className="form-label">Descrição</label>
                  <textarea className="form-input" placeholder="Descreva o problema..." value={description} onChange={e => setDescription(e.target.value)} rows="3" />
                </div>

                <div className="form-group" style={{ marginBottom: '24px' }}>
                  <label className="form-label">Disciplina</label>
                  <select className="form-input" value={discipline} onChange={e => setDiscipline(e.target.value)}>
                    <option value="">Selecione...</option>
                    {DISCIPLINES.map(d => <option key={d} value={d}>{d}</option>)}
                  </select>
                </div>

                <button onClick={saveItem} className="btn-primary" disabled={saving}>
                  {saving ? 'Salvando...' : (editingItem ? 'Salvar Alterações' : 'Salvar Vistoria')}
                </button>
              </div>
            </div>
          );
        })()}
      </main>

      {view === 'list' && !readOnly && !isMarking && !lightbox && !cameraOn && (
        <button className="fab-btn hide-print" onClick={handleNewItem}><Camera size={20} /></button>
      )}

      {!isMarking && !cameraOn && (
        <nav className="bottom-nav hide-print">
          <button onClick={() => goTo('dashboard')} className={view === 'dashboard' ? 'active' : ''}>
            <BarChart3 size={24} /><span>Status</span>
          </button>
          <button onClick={() => goTo('projects')} className={['projects', 'stages', 'locations', 'archived'].includes(view) ? 'active' : ''}>
            <Building2 size={24} /><span>Obras</span>
          </button>
          <button onClick={() => goTo('list')} className={['list', 'form'].includes(view) ? 'active' : ''}>
            <FileText size={24} /><span>Checklists</span>
          </button>
          {role === 'manager' && (
            <button onClick={() => goTo('settings')} className={view === 'settings' ? 'active' : ''}>
              <Settings size={24} /><span>Config</span>
            </button>
          )}
        </nav>
      )}
    </div>
  );
}