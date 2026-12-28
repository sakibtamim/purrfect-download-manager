"use client";

import React, { useEffect } from 'react';
import { useAppStore } from '@/store';

export function StoreHydrator({ children }: { children: React.ReactNode }) {
  const initSettings = useAppStore((state) => state.initSettings);

  useEffect(() => {
    void initSettings();
  }, [initSettings]);

  return <>{children}</>;
}
