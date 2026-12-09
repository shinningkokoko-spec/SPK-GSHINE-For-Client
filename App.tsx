import { useCallback, useEffect, useRef, useState } from 'react';
import { AdminLoginModal, ChangePasswordModal } from './components/AdminModals.tsx';
import { DoctorAppointmentModal } from './components/DoctorAppointmentModal.tsx';
import { HeaderBar } from './components/HeaderBar.tsx';
import { Page1ClientType } from './components/Page1ClientType.tsx';
import { Page2Gallery } from './components/Page2Gallery.tsx';
import { Page3HealthForm } from './components/Page3HealthForm.tsx';
import { Page4Shop } from './components/Page4Shop.tsx';
import { Page5Payment } from './components/Page5Payment.tsx';
import { Page6OrderReview } from './components/Page6OrderReview.tsx';
import { Page7AdminOrders } from './components/Page7AdminOrders.tsx';
import { DEFAULT_MEDICINES } from './data/defaultCatalog.ts';
import { useOnlineStatus } from './hooks/usePWAInstall.ts';
import { ensureCompressedDataUrl, normalizeGalleryPhotos } from './utils/formatters.ts';
import {
  fetchBundledCatalogSnapshot,
  fetchCatalogFromGasDirect,
} from './utils/gasClient.ts';
import {
  loadCatalogFromIndexedDB,
  loadPendingCatalogSync,
  loadPendingOrders,
  removePendingOrder,
  saveCatalogToIndexedDB,
  savePendingCatalogSync,
  saveRoyalClientBackup,
} from './utils/indexedDbStorage.ts';
import { syncDynamicPwaManifest } from './utils/pwaManifest.ts';
import type {
  ClientType,
  EffectiveClientType,
  HealthProfile,
  MedicineItem,
  OrderRecord,
  PageStep,
  PaymentMethod,
  RoyalClientRecord,
} from './types.ts';

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

const CATALOG_CACHE_KEY = 'gshine_catalog_cache_v1';

const EMPTY_PROFILE: HealthProfile = {
  name: '',
  phone: '',
  address: '',
  age: '',
  height: '',
  weight: '',
  city: '',
  chronicConditions: '',
  symptoms: '',
  testoName: '',
  testoSchedule: '',
  testoStatus: 'off',
};

function isDefaultStudioPhoto(src?: unknown): boolean {
  return typeof src === 'string' && src.trim().startsWith('/src/assets/images/');
}

function photoTier(src: string): 0 | 1 | 2 {
  const clean = src.trim();
  if (!clean) return 0;
  if (isDefaultStudioPhoto(clean)) return 1;
  return 2;
}

function chooseSafePhoto(curPhoto: string, incPhoto: string, preferIncoming: boolean): string {
  const cleanCur = typeof curPhoto === 'string' ? curPhoto.trim() : '';
  const cleanInc = typeof incPhoto === 'string' ? incPhoto.trim() : '';
  const curTier = photoTier(cleanCur);
  const incTier = photoTier(cleanInc);

  // Never downgrade a custom uploaded/saved photo to an empty string or default placeholder
  if (curTier > incTier) {
    return cleanCur;
  }
  if (incTier > curTier) {
    return cleanInc;
  }
  return preferIncoming ? cleanInc : cleanCur;
}

function mergeCatalogNonReverting(
  currentList: MedicineItem[],
  incomingList: MedicineItem[]
): MedicineItem[] {
  const curMap = new Map(currentList.map((m) => [m.id, m]));
  return normalizeMedicineList(incomingList).map((inc) => {
    const cur = curMap.get(inc.id);
    if (!cur) return inc;

    const incTime = inc.updatedAt || '';
    const curTime = cur.updatedAt || '';
    const isCurDefault = !curTime || curTime === '2026-01-01T00:00:00.000Z';
    const preferIncoming = isCurDefault || (Boolean(incTime) && incTime > curTime);

    const [cur1, cur2] = normalizeGalleryPhotos(cur);
    const [inc1, inc2] = normalizeGalleryPhotos(inc);

    const next1 = chooseSafePhoto(cur1, inc1, preferIncoming);
    const next2 = chooseSafePhoto(cur2, inc2, preferIncoming);
    const nextShop = chooseSafePhoto(cur.shopPhoto || '', inc.shopPhoto || '', preferIncoming);

    const base = preferIncoming ? inc : cur;
    return {
      ...base,
      galleryPhotos: [next1, next2],
      shopPhoto: nextShop,
      updatedAt: incTime > curTime ? incTime : curTime,
    };
  });
}

function normalizeMedicineList(list: MedicineItem[]): MedicineItem[] {
  return list.map((m) => ({
    ...m,
    galleryPhotos: normalizeGalleryPhotos(m),
  }));
}

function readCachedCatalog(): MedicineItem[] {
  try {
    const raw = localStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return DEFAULT_MEDICINES;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length === 15) {
      return normalizeMedicineList(parsed as MedicineItem[]);
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_MEDICINES;
}

export default function App() {
  const [medicines, setMedicines] = useState<MedicineItem[]>(() => readCachedCatalog());
  const [currentPage, setCurrentPage] = useState<PageStep>(1);

  // Client journey state
  const [clientType, setClientType] = useState<ClientType>('normal');
  const [effectiveClientType, setEffectiveClientType] = useState<EffectiveClientType>('normal');
  const [verifiedRoyal, setVerifiedRoyal] = useState<RoyalClientRecord | null>(null);
  const [profile, setProfile] = useState<HealthProfile>(EMPTY_PROFILE);
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cod');
  const [confirmedOrder, setConfirmedOrder] = useState<OrderRecord | null>(null);

  // Admin state (token kept strictly in React memory; never in localStorage)
  const [adminToken, setAdminToken] = useState<string>('');
  const [adminLoginOpen, setAdminLoginOpen] = useState(false);
  const [changePwdOpen, setChangePwdOpen] = useState(false);
  const [appointmentOpen, setAppointmentOpen] = useState(false);
  const [adminEditMode, setAdminEditMode] = useState(false);

  // Offline / VPN unsynced queue state
  const [hasClientPendingCatalog, setHasClientPendingCatalog] = useState(false);
  const [pendingOrdersCount, setPendingOrdersCount] = useState(0);
  const [serverPendingSync, setServerPendingSync] = useState(false);
  const [retryingSync, setRetryingSync] = useState(false);
  const [syncSuccessToast, setSyncSuccessToast] = useState(false);
  const retryingRef = useRef(false);
  const remoteHydratedRef = useRef(false);

  const isAdmin = Boolean(adminToken);
  const isOnline = useOnlineStatus();
  const hasPendingSync = hasClientPendingCatalog || pendingOrdersCount > 0 || serverPendingSync;

  const adminEditModeRef = useRef(adminEditMode);
  const hasPendingSyncRef = useRef(hasPendingSync);
  const isOnlineRef = useRef(isOnline);
  useEffect(() => {
    adminEditModeRef.current = adminEditMode;
  }, [adminEditMode]);
  useEffect(() => {
    hasPendingSyncRef.current = hasPendingSync;
  }, [hasPendingSync]);
  useEffect(() => {
    isOnlineRef.current = isOnline;
  }, [isOnline]);

  const persistLocalBackup = useCallback((list: MedicineItem[]) => {
    void saveCatalogToIndexedDB(list);
    try {
      localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(list));
    } catch {
      // Remove stale localStorage cache on quota overflow so IndexedDB remains authoritative
      try {
        localStorage.removeItem(CATALOG_CACHE_KEY);
      } catch {
        // Ignore storage errors
      }
    }
  }, []);

  const refreshQueueBadges = useCallback(async () => {
    const [pendingCat, pendingOrds] = await Promise.all([
      loadPendingCatalogSync(),
      loadPendingOrders(),
    ]);
    setHasClientPendingCatalog(Boolean(pendingCat));
    setPendingOrdersCount(pendingOrds.length);
  }, []);

  const fetchLiveCatalog = useCallback(
    async (refreshFromRemote = false) => {
      const pendingLocal = await loadPendingCatalogSync();
      const applyCatalog = (incomingRaw: MedicineItem[]) => {
        const incoming = normalizeMedicineList(incomingRaw);
        setMedicines((prev) => {
          const base = mergeCatalogNonReverting(prev, incoming);
          const merged = pendingLocal
            ? mergeCatalogNonReverting(base, pendingLocal.medicines)
            : base;
          persistLocalBackup(merged);
          return merged;
        });
      };

      // 1. Server backend fetch (runs asynchronously, never blocks local/bundled render)
      const serverPromise = fetchWithTimeout(
        refreshFromRemote ? '/api/catalog?refresh=1' : '/api/catalog',
        { cache: 'no-store' },
        refreshFromRemote ? 10000 : 5000
      )
        .then(async (res) => {
          if (!res.ok) return false;
          const data = (await res.json()) as {
            medicines?: MedicineItem[];
            pendingGasSync?: boolean;
            remoteReachable?: boolean;
          };
          setServerPendingSync(Boolean(data.pendingGasSync));
          if (Array.isArray(data.medicines) && data.medicines.length === 15) {
            applyCatalog(data.medicines);
            if (data.remoteReachable) {
              remoteHydratedRef.current = true;
              return true;
            }
          }
          return false;
        })
        .catch(() => false);

      // 2. Direct browser GAS fetch with strict 3-second connect timeout (silent fallback when blocked without VPN)
      const directPromise = refreshFromRemote
        ? fetchCatalogFromGasDirect(3000, 10000)
            .then((directList) => {
              if (Array.isArray(directList) && directList.length > 0) {
                applyCatalog(directList);
                remoteHydratedRef.current = true;
                return true;
              }
              return false;
            })
            .catch(() => false)
        : Promise.resolve(false);

      // Wait for fast resolution of whichever finishes without blocking UI; silently fall back to bundled/local
      const [serverOk, directOk] = await Promise.all([serverPromise, directPromise]);
      if (serverOk || directOk) {
        return;
      }

      const [idbCached, bundled] = await Promise.all([
        loadCatalogFromIndexedDB(),
        fetchBundledCatalogSnapshot(),
      ]);
      if (Array.isArray(bundled) && bundled.length === 15) {
        applyCatalog(bundled);
      }
      if (Array.isArray(idbCached) && idbCached.length === 15) {
        applyCatalog(idbCached);
      } else if (pendingLocal) {
        applyCatalog(pendingLocal.medicines);
      }
    },
    [persistLocalBackup]
  );

  const retryPendingSync = useCallback(async () => {
    if (retryingRef.current) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    retryingRef.current = true;
    setRetryingSync(true);

    let syncedSomething = false;
    try {
      // 1. Flush any browser-queued catalog edits if Admin token is available
      const pendingCat = await loadPendingCatalogSync();
      if (pendingCat && adminToken) {
        try {
          const res = await fetchWithTimeout(
            '/api/admin/catalog',
            {
              method: 'PUT',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${adminToken}`,
              },
              body: JSON.stringify({ medicines: pendingCat.medicines }),
            },
            48000
          );
          const data = await res.json();
          if (res.ok && data.backendVerified) {
            await savePendingCatalogSync(null);
            setHasClientPendingCatalog(false);
            setServerPendingSync(!data.gasVerified);
            if (Array.isArray(data.medicines) && data.medicines.length === 15) {
              const saved = normalizeMedicineList(data.medicines as MedicineItem[]);
              setMedicines(saved);
              persistLocalBackup(saved);
            }
            if (data.gasVerified) syncedSomething = true;
          }
        } catch {
          // Keep pendingCat queued for next retry
        }
      }

      // 2. Flush any browser-queued orders
      const pendingOrds = await loadPendingOrders();
      for (const entry of pendingOrds) {
        try {
          const res = await fetchWithTimeout(
            '/api/orders',
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(entry.payload),
            },
            22000
          );
          const data = await res.json();
          if (res.ok && data.order) {
            await removePendingOrder(entry.id);
            if (data.royalClient) {
              void saveRoyalClientBackup(data.royalClient as RoyalClientRecord);
            }
            if (data.queuedForSync) {
              setServerPendingSync(true);
            } else {
              syncedSomething = true;
            }
          }
        } catch {
          // Keep order queued for next retry
        }
      }

      // 3. Flush server-side SQLite pending GAS sync
      try {
        const retryRes = await fetchWithTimeout('/api/sync/retry', { method: 'POST' }, 22000);
        if (retryRes.ok) {
          const retryData = await retryRes.json();
          const stillPending = Boolean(retryData.pendingGasSync);
          setServerPendingSync(stillPending);
          if (!stillPending && retryData.gasVerified) {
            syncedSomething = true;
          }
        }
      } catch {
        // Ignore network errors cleanly
      }

      await refreshQueueBadges();
      const [remCat, remOrds] = await Promise.all([loadPendingCatalogSync(), loadPendingOrders()]);
      if (syncedSomething && !remCat && remOrds.length === 0) {
        setSyncSuccessToast(true);
        setTimeout(() => setSyncSuccessToast(false), 4500);
        void fetchLiveCatalog(true);
      }
    } finally {
      retryingRef.current = false;
      setRetryingSync(false);
    }
  }, [adminToken, fetchLiveCatalog, persistLocalBackup, refreshQueueBadges]);

  // Initial load: hydrate local IndexedDB + bundled snapshot immediately, then attempt non-blocking remote sync
  useEffect(() => {
    void (async () => {
      const [idbCached, bundled, pendingCat, pendingOrds] = await Promise.all([
        loadCatalogFromIndexedDB(),
        fetchBundledCatalogSnapshot(),
        loadPendingCatalogSync(),
        loadPendingOrders(),
      ]);
      setHasClientPendingCatalog(Boolean(pendingCat));
      setPendingOrdersCount(pendingOrds.length);

      setMedicines((prev) => {
        let next = prev;
        if (Array.isArray(bundled) && bundled.length === 15) {
          next = mergeCatalogNonReverting(next, bundled);
        }
        if (Array.isArray(idbCached) && idbCached.length === 15) {
          next = mergeCatalogNonReverting(next, idbCached);
        }
        if (pendingCat) {
          next = mergeCatalogNonReverting(next, pendingCat.medicines);
        }
        return next;
      });

      void fetchLiveCatalog(true);
    })();
    void syncDynamicPwaManifest();
    const onLogoUpdated = () => {
      void syncDynamicPwaManifest();
    };
    window.addEventListener('gshine-logo-updated', onLogoUpdated);
    return () => {
      window.removeEventListener('gshine-logo-updated', onLogoUpdated);
    };
  }, [fetchLiveCatalog]);

  // Background polling, focus hydration, and auto-sync retry without re-triggering startup hooks
  useEffect(() => {
    const pollInterval = setInterval(() => {
      if (!adminEditModeRef.current) {
        void fetchLiveCatalog(!remoteHydratedRef.current);
      }
    }, 10000);

    const retryInterval = setInterval(() => {
      if (hasPendingSyncRef.current && isOnlineRef.current) {
        void retryPendingSync();
      }
    }, 20000);

    const onOnline = () => {
      void retryPendingSync();
      if (!adminEditModeRef.current) {
        void fetchLiveCatalog(true);
      }
    };
    const onFocus = () => {
      if (!adminEditModeRef.current) {
        void fetchLiveCatalog(true);
      }
      if (hasPendingSyncRef.current) {
        void retryPendingSync();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (!adminEditModeRef.current) {
          void fetchLiveCatalog(true);
        }
        if (hasPendingSyncRef.current) {
          void retryPendingSync();
        }
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(pollInterval);
      clearInterval(retryInterval);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fetchLiveCatalog, retryPendingSync]);

  // Scroll to top smoothly on page change
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, [currentPage]);

  const handleSelectNormal = () => {
    setClientType('normal');
    setEffectiveClientType('normal');
    setVerifiedRoyal(null);
    setConfirmedOrder(null);
    setCurrentPage(2);
  };

  const handleSelectFtm = () => {
    setClientType('ftm');
    setEffectiveClientType('ftm');
    setVerifiedRoyal(null);
    setConfirmedOrder(null);
    setCurrentPage(2);
  };

  const handleRoyalVerified = (record: RoyalClientRecord) => {
    setVerifiedRoyal(record);
    setClientType('royal');
    setEffectiveClientType(record.clientType);
    setProfile(record.profile);
    setConfirmedOrder(null);
    setCurrentPage(2);
  };

  const handlePage2Proceed = () => {
    if (clientType === 'royal' && verifiedRoyal) {
      // Royal Client skips Page 3 and goes directly to Page 4 Shop
      setCurrentPage(4);
    } else {
      setCurrentPage(3);
    }
  };

  const handleGoBack = () => {
    if (currentPage === 7) {
      setCurrentPage(4);
      return;
    }
    if (currentPage === 6) {
      setCurrentPage(5);
      return;
    }
    if (currentPage === 5) {
      setCurrentPage(4);
      return;
    }
    if (currentPage === 4) {
      if (clientType === 'royal' && verifiedRoyal) {
        setCurrentPage(2);
      } else {
        setCurrentPage(3);
      }
      return;
    }
    if (currentPage === 3) {
      setCurrentPage(2);
      return;
    }
    if (currentPage === 2) {
      setCurrentPage(1);
    }
  };

  const handleNavigateHome = () => {
    setCurrentPage(1);
  };

  const handleStartNewOrder = () => {
    setQuantities({});
    setConfirmedOrder(null);
    setVerifiedRoyal(null);
    setProfile(EMPTY_PROFILE);
    setClientType('normal');
    setEffectiveClientType('normal');
    setCurrentPage(1);
  };

  const handleSaveCatalog = async (
    updated: MedicineItem[]
  ): Promise<{
    ok: boolean;
    queuedLocally?: boolean;
    error?: string;
    warning?: string;
    medicines?: MedicineItem[];
  }> => {
    if (!adminToken) {
      return { ok: false, error: 'Admin ဝင်ရောက်ခွင့် သက်တမ်းကုန်ဆုံးသွားပါသည် — ထပ်မံဝင်ရောက်ပါ' };
    }

    const nowIso = new Date().toISOString();
    // Ensure every uploaded data:image photo is compressed (720px / 0.78) and saved locally right away
    const normalized = await Promise.all(
      updated.map(async (med) => {
        const [slot1, slot2] = normalizeGalleryPhotos(med.galleryPhotos);
        const [compressed1, compressed2] = await Promise.all([
          slot1 ? ensureCompressedDataUrl(slot1) : Promise.resolve(''),
          slot2 ? ensureCompressedDataUrl(slot2) : Promise.resolve(''),
        ]);
        return {
          ...med,
          galleryPhotos: [compressed1, compressed2],
          shopPhoto: med.shopPhoto ? await ensureCompressedDataUrl(med.shopPhoto) : '',
          updatedAt: nowIso,
        };
      })
    );

    // Immediately safeguard edits in React state + IndexedDB + localStorage
    setMedicines(normalized);
    persistLocalBackup(normalized);

    try {
      const res = await fetchWithTimeout(
        '/api/admin/catalog',
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ medicines: normalized }),
        },
        48000
      );
      const data = await res.json();
      if (!res.ok || !Array.isArray(data.medicines) || !data.backendVerified) {
        await savePendingCatalogSync({
          medicines: normalized,
          updatedAt: nowIso,
          queuedAt: nowIso,
        });
        setHasClientPendingCatalog(true);
        return {
          ok: true,
          queuedLocally: true,
          medicines: normalized,
          warning:
            data.error ||
            'စက်ထဲတွင် သိမ်းဆည်းပြီးပါပြီ — ချိတ်ဆက်မှုရရှိသည်နှင့် Google Sheets သို့ အလိုအလျောက် Sync လုပ်ပေးပါမည်',
        };
      }

      const saved = normalizeMedicineList(data.medicines as MedicineItem[]);
      setMedicines(saved);
      persistLocalBackup(saved);
      await savePendingCatalogSync(null);
      setHasClientPendingCatalog(false);

      if (!data.gasVerified) {
        setServerPendingSync(true);
        return {
          ok: true,
          queuedLocally: true,
          medicines: saved,
          warning:
            'စက်ထဲတွင် သိမ်းဆည်းပြီးပါပြီ — Google Sheets (VPN/အင်တာနက်) ချိတ်ဆက်မှုရရှိသည်နှင့် အလိုအလျောက် Sync လုပ်ပေးပါမည်',
        };
      }

      setServerPendingSync(false);
      void syncDynamicPwaManifest();
      return {
        ok: true,
        medicines: saved,
      };
    } catch {
      await savePendingCatalogSync({
        medicines: normalized,
        updatedAt: nowIso,
        queuedAt: nowIso,
      });
      setHasClientPendingCatalog(true);
      return {
        ok: true,
        queuedLocally: true,
        medicines: normalized,
        warning:
          'အင်တာနက်/VPN မရသေးသဖြင့် စက်ထဲတွင် သိမ်းဆည်းပြီးပါပြီ — ချိတ်ဆက်မှုရရှိသည်နှင့် Google Sheets သို့ အလိုအလျောက် Sync လုပ်ပေးပါမည်',
      };
    }
  };

  const handleImmediateCatalogUpdate = useCallback(
    (updated: MedicineItem[]) => {
      const normalized = normalizeMedicineList(updated);
      setMedicines(normalized);
      persistLocalBackup(normalized);
    },
    [persistLocalBackup]
  );

  const handleToggleAdminEdit = (editing: boolean) => {
    setAdminEditMode(editing);
    if (!editing) {
      void fetchLiveCatalog(true);
    }
  };

  const handleAdminLoginSuccess = (token: string) => {
    setAdminToken(token);
    setAdminLoginOpen(false);
    setAdminEditMode(true);
    void fetchLiveCatalog(true);
    void retryPendingSync();
    if (currentPage === 1 || currentPage === 3 || currentPage === 5 || currentPage === 6) {
      setCurrentPage(4);
    }
  };

  const handleAdminNavigate = (targetPage: PageStep) => {
    if (targetPage === 2 || targetPage === 4) {
      setAdminEditMode(true);
    }
    setCurrentPage(targetPage);
  };

  const handleAdminLogout = () => {
    setAdminToken('');
    setAdminEditMode(false);
    if (currentPage === 7) {
      setCurrentPage(1);
    }
    void fetchLiveCatalog(true);
  };

  const cartBottles = Object.values(quantities).reduce((sum, n) => sum + (n || 0), 0);

  return (
    <div className="min-h-screen bg-[#0D0D0F] bg-obsidian-glow text-[#F5F2EB] flex flex-col">
      <HeaderBar
        currentPage={currentPage}
        onGoBack={handleGoBack}
        onNavigateHome={handleNavigateHome}
        onTriggerAdminModal={() => {
          if (!isAdmin) setAdminLoginOpen(true);
        }}
        onOpenAppointment={() => setAppointmentOpen(true)}
        isAdmin={isAdmin}
        adminViewPage={currentPage}
        onAdminNavigate={handleAdminNavigate}
        onOpenChangePassword={() => setChangePwdOpen(true)}
        onAdminLogout={handleAdminLogout}
        cartBottles={cartBottles}
        onGoToShopOrReview={() => setCurrentPage(5)}
      />

      <div className="flex-1">
        {currentPage === 1 && (
          <Page1ClientType
            onSelectNormal={handleSelectNormal}
            onSelectFtm={handleSelectFtm}
            onRoyalVerified={handleRoyalVerified}
            verifiedRoyal={verifiedRoyal}
            selectedClientType={clientType}
          />
        )}

        {currentPage === 2 && (
          <Page2Gallery
            medicines={medicines}
            isAdmin={isAdmin}
            adminEditMode={adminEditMode}
            onToggleAdminEdit={handleToggleAdminEdit}
            onSaveCatalog={handleSaveCatalog}
            onImmediateUpdate={handleImmediateCatalogUpdate}
            onProceed={handlePage2Proceed}
            isRoyalClient={clientType === 'royal' && Boolean(verifiedRoyal)}
          />
        )}

        {currentPage === 3 && (
          <Page3HealthForm
            clientType={effectiveClientType}
            profile={profile}
            onChange={setProfile}
            onSubmitNext={() => setCurrentPage(4)}
          />
        )}

        {currentPage === 4 && (
          <Page4Shop
            medicines={medicines}
            quantities={quantities}
            onUpdateQuantity={(medId, nextQty) =>
              setQuantities((prev) => ({ ...prev, [medId]: nextQty }))
            }
            effectiveClientType={effectiveClientType}
            profile={profile}
            isAdmin={isAdmin}
            adminEditMode={adminEditMode}
            onToggleAdminEdit={handleToggleAdminEdit}
            onSaveCatalog={handleSaveCatalog}
            onProceedToPayment={() => setCurrentPage(5)}
          />
        )}

        {currentPage === 5 && (
          <Page5Payment
            selectedMethod={paymentMethod}
            onSelectMethod={setPaymentMethod}
            onProceedToReview={() => setCurrentPage(6)}
          />
        )}

        {currentPage === 6 && (
          <Page6OrderReview
            clientType={clientType}
            effectiveClientType={effectiveClientType}
            existingRoyalCode={verifiedRoyal?.code || ''}
            profile={profile}
            medicines={medicines}
            quantities={quantities}
            paymentMethod={paymentMethod}
            confirmedOrder={confirmedOrder}
            onOrderConfirmed={(order) => setConfirmedOrder(order)}
            onStartNewOrder={handleStartNewOrder}
            onSyncQueued={() => {
              setServerPendingSync(true);
              void refreshQueueBadges();
            }}
          />
        )}

        {currentPage === 7 && isAdmin && (
          <Page7AdminOrders adminToken={adminToken} medicines={medicines} />
        )}
      </div>

      {/* Quiet Editorial Footer */}
      {currentPage !== 4 && (
        <footer className="border-t border-[#C59B27]/40 bg-[#0A0A0C] py-8 px-4 sm:px-8 text-center">
          <p className="font-editorial text-sm text-[#F3D57B] font-semibold tracking-wide">
            Shwe Paw Kyune - G Shine
          </p>
          <p className="text-xs text-[#B8B09E] mt-1">
            အစွမ်းထက် ၁၀၀% သဘာဝ အပင် စွမ်းအားမြင့် Herbal Medicine
          </p>
        </footer>
      )}

      {/* Hidden Admin Login Modal */}
      <AdminLoginModal
        open={adminLoginOpen}
        onClose={() => setAdminLoginOpen(false)}
        onSuccess={handleAdminLoginSuccess}
      />

      {/* Change Password Modal */}
      <ChangePasswordModal
        open={changePwdOpen}
        adminToken={adminToken}
        onClose={() => setChangePwdOpen(false)}
        onSyncQueued={() => setServerPendingSync(true)}
      />

      {/* Dr. Hein Thu Zaw Appointment Modal */}
      <DoctorAppointmentModal
        open={appointmentOpen}
        onClose={() => setAppointmentOpen(false)}
      />

      {/* Non-blocking Offline / Pending Remote Sync / Auto-Synced Notice */}
      {(!isOnline || hasPendingSync || syncSuccessToast) && (
        <div
          role="status"
          className="fixed bottom-4 left-4 right-4 sm:right-auto sm:max-w-lg z-50 border border-[#C59B27] bg-[#161513] text-[#F3D57B] shadow-2xl px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3"
        >
          <span className="leading-relaxed font-medium">
            {!isOnline
              ? 'အင်တာနက် ချိတ်ဆက်မှု မရှိပါ — စက်ထဲတွင် သိမ်းဆည်းထားပြီး အွန်လိုင်းပြန်ရသည်နှင့် အလိုအလျောက် Sync လုပ်ပေးပါမည်'
              : hasPendingSync
                ? 'စက်ထဲတွင် သိမ်းဆည်းပြီးပါပြီ — Google Sheets (VPN/အင်တာနက်) ချိတ်ဆက်မှုရရှိသည်နှင့် အလိုအလျောက် Sync လုပ်ပေးပါမည်'
                : 'Google Sheets သို့ အောင်မြင်စွာ Sync လုပ်ပြီးပါပြီ'}
          </span>
          {isOnline && hasPendingSync && (
            <button
              type="button"
              onClick={() => void retryPendingSync()}
              disabled={retryingSync}
              className="px-3 py-1.5 text-[11px] font-semibold bg-gradient-to-b from-[#D4AF37] to-[#AA821B] hover:from-[#E2BF4E] hover:to-[#BA9023] text-[#0D0D0F] border border-[#F3D57B]/70 disabled:opacity-50 transition-colors cursor-pointer shrink-0"
            >
              {retryingSync ? 'Sync လုပ်နေသည်...' : 'ယခု Sync လုပ်မည်'}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
