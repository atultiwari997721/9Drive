import { useEffect, useState } from 'react'

export function AvatarStack({
  count,
  avatarUrl,
  label,
}: {
  count: number
  avatarUrl?: string | null
  label?: string
}) {
  const [imgError, setImgError] = useState(false)

  useEffect(() => {
    setImgError(false)
  }, [avatarUrl])

  if (avatarUrl && !imgError) {
    return (
      <img
        src={avatarUrl}
        alt={label ? `${label} avatar` : 'Account avatar'}
        referrerPolicy="no-referrer"
        onError={() => setImgError(true)}
        className="h-5 w-5 shrink-0 rounded-full border border-slate-200 object-cover"
      />
    )
  }

  const initial = (label ?? 'U').trim().charAt(0).toUpperCase() || 'U'
  return (
    <div className="flex -space-x-2">
      {Array.from({ length: Math.max(1, Math.min(count, 3)) }).map((_, index) => (
        <span
          key={index}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-white bg-gradient-to-br from-blue-500 to-indigo-600 text-[10px] font-bold text-white"
        >
          {initial}
        </span>
      ))}
    </div>
  )
}
