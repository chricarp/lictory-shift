import { storage } from "./store.ts";

// What this browser remembers about single jobs, such as how far someone read. Bounded: the jobs
// touched last stay.

const MOST = 200;
type Kept<T> = [id: string, value: T][];
export const recall = <T>(key: string, id: string): T | undefined =>
  storage.read<Kept<T>>(key, []).find(([known]) => known === id)?.[1];
export const remember = <T>(key: string, id: string, value: T): void =>
  storage.write(
    key,
    [[id, value], ...storage.read<Kept<T>>(key, []).filter(([known]) => known !== id)].slice(
      0,
      MOST,
    ),
  );
