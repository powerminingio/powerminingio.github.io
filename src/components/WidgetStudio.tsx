'use client'

import { ExternalLink } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from './ui/button'
import { Card, CardTitle } from './ui/pm'

const STUDIO_URL = 'https://studio.powermining.io'

/** Points Bitcube owners at the studio; the flasher cannot tell which miner they have. */
export default function WidgetStudio({ step }: { step?: number }) {
  const { t } = useTranslation()

  return (
    <Card glass labelledBy="studio-title" className="w-full max-w-[330px] space-y-3 text-left lg:max-w-[400px]">
      <CardTitle id="studio-title" step={step}>
        {t('studio.title')}
      </CardTitle>

      <p className="text-[13px] leading-relaxed text-muted-foreground">{t('studio.description')}</p>

      <Button asChild className="w-full">
        <a href={STUDIO_URL} target="_blank" rel="noopener noreferrer">
          {t('studio.open')}
          <ExternalLink />
        </a>
      </Button>
    </Card>
  )
}
