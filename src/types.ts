export type ClientType = 'normal' | 'ftm' | 'royal';
export type EffectiveClientType = 'normal' | 'ftm';

export type RestrictionType = 'none' | 'doctor' | 'testo' | 'both';

export interface CustomTableRow {
  id: string;
  col1: string;
  col2: string;
}

export interface CustomTableData {
  header1: string;
  header2: string;
  rows: CustomTableRow[];
}

export interface MedicineItem {
  id: number;
  name: string;
  price: number;
  galleryPhotos: string[];
  shopPhoto: string;
  restriction: RestrictionType;
  customNote: string;
  customTable: CustomTableData | null;
  updatedAt: string;
}

export interface HealthProfile {
  name: string;
  phone: string;
  address: string;
  age: string;
  height: string;
  weight: string;
  city: string;
  chronicConditions: string;
  symptoms: string;
  testoName: string;
  testoSchedule: string;
  testoStatus: 'on' | 'off';
}

export interface RoyalClientRecord {
  code: string;
  clientType: EffectiveClientType;
  profile: HealthProfile;
  createdAt: string;
  updatedAt: string;
}

export type PaymentMethod = 'cod' | 'prepaid' | 'overseas_cargo';

export interface OrderItem {
  medicineId: number;
  medicineName: string;
  unitPrice: number;
  quantity: number;
  lineTotal: number;
}

export interface OrderRecord {
  id: string;
  month: string; // YYYY-MM
  createdAt: string;
  clientType: ClientType;
  effectiveClientType: EffectiveClientType;
  royalCode: string;
  profile: HealthProfile;
  items: OrderItem[];
  totalBottles: number;
  totalAmount: number;
  paymentMethod: PaymentMethod;
  viberShared: boolean;
}

export type PageStep = 1 | 2 | 3 | 4 | 5 | 6 | 7;
