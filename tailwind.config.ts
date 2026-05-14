import type { Config } from 'tailwindcss'

export default {
  darkMode: 'class',
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        'slate': {
          DEFAULT: '#555b6e',
          100: '#111216',
          200: '#22242c',
          300: '#333642',
          400: '#434858',
          500: '#555b6e',
          600: '#707891',
          700: '#949aac',
          800: '#b8bbc8',
          900: '#dbdde3'
        },
        'teal': {
          DEFAULT: '#89b0ae',
          100: '#192525',
          200: '#324b49',
          300: '#4b706e',
          400: '#649593',
          500: '#89b0ae',
          600: '#a0bfbe',
          700: '#b7cfce',
          800: '#cfdfde',
          900: '#e7efef'
        },
        'cyan': {
          DEFAULT: '#bee3db',
          100: '#193b33',
          200: '#327567',
          300: '#4bb09a',
          400: '#84cabb',
          500: '#bee3db',
          600: '#cce9e3',
          700: '#d8eeea',
          800: '#e5f4f1',
          900: '#f2f9f8'
        },
        'snow': {
          DEFAULT: '#faf9f9',
          100: '#362d2d',
          200: '#6d5b5b',
          300: '#9f8c8c',
          400: '#cdc3c3',
          500: '#faf9f9',
          600: '#fbfbfb',
          700: '#fcfcfc',
          800: '#fdfdfd',
          900: '#fefefe'
        },
        'peach': {
          DEFAULT: '#ffd6ba',
          100: '#582300',
          200: '#af4600',
          300: '#ff6b08',
          400: '#ffa060',
          500: '#ffd6ba',
          600: '#ffddc6',
          700: '#ffe5d4',
          800: '#ffeee2',
          900: '#fff6f1'
        },
        background: 'rgb(var(--background) / <alpha-value>)',
        foreground: 'rgb(var(--foreground) / <alpha-value>)',
        card: {
          DEFAULT: 'rgb(var(--card) / <alpha-value>)',
          foreground: 'rgb(var(--card-foreground) / <alpha-value>)',
        },
        popover: {
          DEFAULT: 'rgb(var(--popover) / <alpha-value>)',
          foreground: 'rgb(var(--popover-foreground) / <alpha-value>)',
        },
        primary: {
          DEFAULT: 'rgb(var(--primary) / <alpha-value>)',
          foreground: 'rgb(var(--primary-foreground) / <alpha-value>)',
        },
        secondary: {
          DEFAULT: 'rgb(var(--secondary) / <alpha-value>)',
          foreground: 'rgb(var(--secondary-foreground) / <alpha-value>)',
        },
        muted: {
          DEFAULT: 'rgb(var(--muted) / <alpha-value>)',
          foreground: 'rgb(var(--muted-foreground) / <alpha-value>)',
        },
        accent: {
          DEFAULT: 'rgb(var(--accent) / <alpha-value>)',
          foreground: 'rgb(var(--accent-foreground) / <alpha-value>)',
        },
        destructive: {
          DEFAULT: 'rgb(var(--destructive) / <alpha-value>)',
          foreground: 'rgb(var(--destructive-foreground) / <alpha-value>)',
        },
        border: 'rgb(var(--border) / <alpha-value>)',
        input: 'rgb(var(--input) / <alpha-value>)',
        ring: 'rgb(var(--ring) / <alpha-value>)',
      },
      borderRadius: {
        lg: 'var(--radius)',
        md: 'calc(var(--radius) - 2px)',
        sm: 'calc(var(--radius) - 4px)',
      },
    },
  },
  plugins: [],
} as Config
