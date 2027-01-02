
import { useRef, useState } from 'react';

type PaymentPhase =
  | 'idle'
  | 'creating'
  | 'loading'
  | 'checkout'
  | 'verifying'
  | 'success'
  | 'review';

export default function PaymentProduction() {
  const checkoutParams = new URLSearchParams(
    window.location.hash.split('?')[1] || ''
  );
  const [cateringOrderId, setCateringOrderId] = useState(
    checkoutParams.get('cateringOrderId') || ''
  );
  const [paymentToken, setPaymentToken] = useState(checkoutParams.get('paymentToken') || '');
  const [phase, setPhase] = useState<PaymentPhase>('idle');

  const processingRef = useRef(false);
  const sessionCreatedRef = useRef(false);

  const isProcessing =
    phase === 'creating' ||
    phase === 'loading' ||
    phase === 'checkout' ||
    phase === 'verifying';

  const isButtonDisabled =
    isProcessing ||
    phase === 'success' ||
    phase === 'review';

  const buttonText = (() => {
    switch (phase) {
      case 'creating':
        return '⏳ جاري إنشاء جلسة الدفع...';

      case 'loading':
        return '⏳ جاري تحميل نموذج البنك...';

      case 'checkout':
        return '✅ نموذج البنك مفتوح — أكمل من النموذج';

      case 'verifying':
        return '⏳ جاري التحقق من نتيجة الدفع...';

      case 'success':
        return '✅ تم تأكيد الدفع';

      case 'review':
        return '⚠️ يرجى مراجعة حالة جلسة الدفع';

      default:
        return '💳 المتابعة للدفع — 1.00 د.أ';
    }
  })();

  const releaseBeforeSession = () => {
    processingRef.current = false;
    setPhase('idle');
  };

  const testBankConnection = async () => {
    if (processingRef.current || isButtonDisabled) {
      return;
    }

    processingRef.current = true;
    setPhase('creating');

    try {
      const bookingId = cateringOrderId.trim();
      const token = paymentToken.trim();

      const validBookingId =
        /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
          bookingId
        );

      if (!validBookingId) {
        alert('أدخل رقم حجز الكيترينج الصحيح أولاً');
        return;
      }

      if (!token) {
        alert('أدخل رمز رابط الدفع الصادر من الإدارة');
        return;
      }

      // Create a restricted production checkout session.
      const response = await fetch(
        '/.netlify/functions/create-production-payment-session',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            cateringOrderId: bookingId,
            paymentToken: token
          })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        alert(
          typeof data.error === 'string'
            ? data.error
            : `تعذّر إنشاء جلسة الدفع (HTTP ${response.status})`
        );
        return;
      }

      // The backend has already created the bank session.
      // Do not allow another session request from this page.
      sessionCreatedRef.current = true;

      if (!data.token || !data.orderId) {
        throw new Error('Incomplete bank session response');
      }

      sessionStorage.setItem(
        'setatbyotProductionOrderId',
        data.orderId
      );

      if (
        !data.clientLibrary ||
        !data.clientLibraryIntegrity
      ) {
        throw new Error('Bank SDK information is missing');
      }

      setPhase('loading');

      // Load the official bank SDK with integrity protection.
      await new Promise<void>((resolve, reject) => {
        const script = document.createElement('script');

        script.src = data.clientLibrary;
        script.integrity = data.clientLibraryIntegrity;
        script.crossOrigin = 'anonymous';
        script.async = true;

        script.onload = () => {
          resolve();
        };

        script.onerror = () => {
          reject(
            new Error('Failed to load bank SDK')
          );
        };

        document.body.appendChild(script);
      });

      const bankAccept = (window as any).Accept;

      if (typeof bankAccept !== 'function') {
        throw new Error('Bank SDK unavailable');
      }

      const accept = await bankAccept(data.token);

      const up = await accept.unifiedPayments();

      const orderId = sessionStorage.getItem(
        'setatbyotProductionOrderId'
      );

      if (!orderId) {
        throw new Error('Production order ID is missing');
      }

      // The bank form is ready.
      // Keep the main button disabled to prevent duplicate sessions.
      setPhase('checkout');

      const transientToken = await up.show({
        containers: {
          paymentSelection: '#payment-form'
        }
      });

      if (!transientToken) {
        setPhase('review');
        alert(
          'لم يتم إكمال اختيار طريقة الدفع. لا تنشئ جلسة جديدة قبل مراجعة حالة الطلب.'
        );
        return;
      }

      if (typeof up.complete !== 'function') {
        throw new Error(
          'Bank checkout completion is unavailable'
        );
      }

      setPhase('verifying');

      const resultJWT = await up.complete(
        transientToken
      );

      if (typeof resultJWT !== 'string') {
        throw new Error(
          'Unexpected bank payment result'
        );
      }

      // Verify the bank result on the server.
      const verifyResponse = await fetch(
        '/.netlify/functions/verify-production-payment-result',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            orderId,
            resultJWT
          })
        }
      );

      const verification = await verifyResponse.json();

      // Bank confirmed payment, but Render synchronization is pending.
      if (
        verification.signatureVerified === true &&
        verification.paymentConfirmed === true &&
        verification.cateringSynced === false
      ) {
        setPhase('review');

        alert(
          '✅ البنك أكد الدفع، لكن تحديث حالة حجز الكاترينج ما زال معلقاً. لا تحاول الدفع مرة ثانية. تواصل مع الإدارة.'
        );

        return;
      }

      // Payment is fully confirmed and synchronized.
      if (
        verifyResponse.ok &&
        verification.signatureVerified === true &&
        verification.paymentConfirmed === true &&
        verification.cateringSynced === true
      ) {
        sessionStorage.removeItem(
          'setatbyotProductionOrderId'
        );

        setPhase('success');

        alert(
          '✅ تم تأكيد الدفع ومزامنة حجز الكاترينج بنجاح.'
        );

        return;
      }

      // An unsuccessful or unclear verification must not trigger
      // another checkout automatically.
      setPhase('review');

      alert(
        'تعذّر تأكيد حالة الدفع بشكل نهائي. لا تكرر عملية الدفع قبل مراجعة السجلات.'
      );

    } catch (error) {
      console.error(
        'Production payment error:',
        error
      );

      if (sessionCreatedRef.current) {
        setPhase('review');

        alert(
          'حدث خطأ بعد إنشاء جلسة الدفع. يرجى مراجعة حالة العملية قبل إعادة المحاولة.'
        );
      } else {
        alert(
          'تعذّر إنشاء جلسة الدفع. راجع تفاصيل الخطأ قبل المحاولة مجدداً.'
        );
      }

    } finally {
      // Release the button only if no bank session was created.
      if (!sessionCreatedRef.current) {
        releaseBeforeSession();
      }
    }
  };

  return (
    <main
      style={{
        minHeight: '100vh',
        background: 'var(--background)',
        color: 'var(--foreground)',
        display: 'grid',
        placeItems: 'center',
        padding: '24px'
      }}
    >
      <section
        style={{
          width: '100%',
          maxWidth: '480px',
          padding: '32px',
          border: '1px solid #D9BB70',
          borderRadius: '20px',
          textAlign: 'center'
        }}
      >
        <p
          style={{
            color: '#B18C41',
            fontWeight: 700
          }}
        >
          SETAT BYOT — SECURE PAYMENT
        </p>

        <h1>الدفع الإلكتروني</h1>

        <p>
          الدفع الإلكتروني عبر بنك الاتحاد
        </p>

        <label
          htmlFor="catering-booking-id"
          style={{
            display: 'block',
            marginTop: '20px'
          }}
        >
          رقم حجز الكيترينج
        </label>

        <input
          id="catering-booking-id"
          type="text"
          value={cateringOrderId}
          onChange={(event) =>
            setCateringOrderId(event.target.value)
          }
          disabled={isButtonDisabled}
          placeholder="الصق رقم الحجز المعتمد"
          style={{
            width: '100%',
            padding: '12px',
            marginTop: '8px',
            boxSizing: 'border-box',
            borderRadius: '8px'
          }}
        />

        <label
          htmlFor="payment-token"
          style={{
            display: 'block',
            marginTop: '16px'
          }}
        >
          رمز رابط الدفع
        </label>

        <input
          id="payment-token"
          type="password"
          value={paymentToken}
          onChange={(event) =>
            setPaymentToken(event.target.value)
          }
          disabled={isButtonDisabled}
          placeholder="الصق رمز الدفع الصادر من الإدارة"
          style={{
            width: '100%',
            padding: '12px',
            marginTop: '8px',
            boxSizing: 'border-box',
            borderRadius: '8px'
          }}
        />

        <button
          type="button"
          onClick={testBankConnection}
          disabled={isButtonDisabled}
          style={{
            width: '100%',
            padding: '15px',
            marginTop: '20px',
            backgroundColor: '#123F39',
            color: '#E8C566',
            border: '1px solid #E8C566',
            borderRadius: '12px',
            fontSize: '17px',
            fontWeight: 'bold',
            cursor: isButtonDisabled
              ? 'not-allowed'
              : 'pointer',
            opacity: isButtonDisabled ? 0.85 : 1
          }}
        >
          {buttonText}
        </button>

        {phase === 'checkout' && (
          <p
            role="status"
            style={{
              color: '#B18C41',
              marginTop: '12px',
              fontSize: '14px'
            }}
          >
            نموذج الدفع مفتوح بالأسفل.
            الزر الرئيسي مقفل لمنع إنشاء طلب مكرر.
          </p>
        )}

        {phase === 'review' && (
          <p
            role="alert"
            style={{
              color: '#B18C41',
              marginTop: '12px',
              fontSize: '14px'
            }}
          >
            يرجى مراجعة حالة جلسة الدفع
            قبل أي محاولة جديدة.
          </p>
        )}

        <div
          id="payment-form"
          style={{
            marginTop: '24px',
            textAlign: 'start'
          }}
        />

        <p
          style={{
            fontSize: '14px',
            marginTop: '20px'
          }}
        >
          تنبيه: هذه عملية دفع حقيقية بقيمة دينار أردني واحد.
        </p>
      </section>
    </main>
  );
}
