import { useRef, useState } from 'react';

export default function PaymentSandbox() {
  const [cateringOrderId, setCateringOrderId] = useState('');
  const bookingInputRef = useRef<HTMLInputElement>(null);
const paymentTokenInputRef = useRef<HTMLInputElement>(null);
  const [paymentToken, setPaymentToken] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
const processingRef = useRef(false);
  
const releaseProcessing = () => {
  processingRef.current = false;
  setIsProcessing(false);
};

  const testBankConnection = async () => {
  if (processingRef.current) return;

  processingRef.current = true;
  setIsProcessing(true);
  let bankScriptStarted = false;

  try {
const bookingId = bookingInputRef.current?.value.trim() ?? '';
console.log('Booking ID at click:', {
  length: bookingId.length,
  valid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bookingId)
});

if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(bookingId)) {
  alert('أدخل رقم حجز الكيترينج الصحيح أولاً');
  return;
}

const response = await fetch(
  '/.netlify/functions/create-payment-session',
  {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json'
    },
  body: JSON.stringify({
  cateringOrderId: bookingId,
paymentToken: paymentTokenInputRef.current?.value.trim() ?? ''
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

if (!data.token) {
  alert('لم يرجع البنك رمز جلسة الدفع');
  return;
}
      if (!data.orderId) {
        alert('تعذّر إنشاء رقم الطلب التجريبي');
        return;
      }

      sessionStorage.setItem(
        'setatbyotSandboxOrderId',
        data.orderId
      );

      if (!data.clientLibrary || !data.clientLibraryIntegrity) {
        alert('بيانات نموذج الدفع غير مكتملة');
        return;
      }

      const script = document.createElement('script');

      script.src = data.clientLibrary;
      script.integrity = data.clientLibraryIntegrity;
      script.crossOrigin = 'anonymous';
      script.async = true;

      script.onload = async () => {
        try {
          const bankAccept = (window as any).Accept;

          if (typeof bankAccept !== 'function') {
            throw new Error('Bank SDK unavailable');
          }

          const accept = await bankAccept(data.token);
          const up = await accept.unifiedPayments();

          const orderId = sessionStorage.getItem(
            'setatbyotSandboxOrderId'
          );

          if (!orderId) {
            alert('رقم الطلب التجريبي غير موجود');
            return;
          }

          const transientToken = await up.show({
            containers: {
              paymentSelection: '#payment-form'
            }
          });

          if (!transientToken) {
            return;
          }

          if (typeof up.complete !== 'function') {
            alert('إتمام الدفع غير متاح في جلسة البنك الحالية');
            return;
          }

          const resultJWT = await up.complete(transientToken);

          if (typeof resultJWT !== 'string') {
            alert('نتيجة البنك غير متوقعة. لم يتم تأكيد الدفع.');
            return;
          }

          const verifyResponse = await fetch(
            '/.netlify/functions/verify-payment-result',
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

         if (
  verification.signatureVerified === true &&
  verification.paymentConfirmed === true &&
  verification.cateringSynced === false
) {
  alert(
    '✅ البنك أكد الدفع، لكن تحديث حالة الحجز ما زال معلّقاً. لا تحاول الدفع مرة ثانية. تواصل مع الإدارة لمتابعة تأكيد الحجز.'
  );
  return;
} {
            alert(
              'تعذّر التحقق من عملية الدفع. لم يتم تأكيد الدفع.'
            );
            return;
          }

          if (verification.paymentConfirmed !== true) {
            alert(
              'تم التحقق من توقيع البنك، لكن لم يتم تأكيد تسجيل الدفع.'
            );
            return;
          }

          // Remove the completed sandbox order from this browser session
          sessionStorage.removeItem(
            'setatbyotSandboxOrderId'
          );

          // Show success only after server-side confirmation
          alert(
            '✅ تم الدفع التجريبي بنجاح! تم تأكيد العملية وتسجيلها في قاعدة البيانات.'
          );

        } catch (error) {
          console.error('Sandbox checkout error:', error);

          alert(
            'تعذّر إكمال عملية الدفع التجريبية. يرجى التحقق من حالتها قبل إعادة المحاولة.'
          );
        }
        finally {
          releaseProcessing();
        }
      };

    script.onerror = () => {
  releaseProcessing();
  alert('تعذّر تحميل مكتبة الدفع من البنك');
};
      bankScriptStarted = true; 
      document.body.appendChild(script);

    } catch (error) {
      console.error('Sandbox session error:', error);

      alert(
        'تعذّر الاتصال بخدمة الدفع التجريبية على Netlify'
      );
      } finally {
  if (!bankScriptStarted) {
    releaseProcessing();
    } }
  };

  return (
    <main
      style={{
        minHeight: '100vh',
        background: 'var(--background)',
        color: 'var(--foreground)',
        display: 'grid',
        placeItems: 'center',
        padding: '24px',
      }}
    >
      <section
        style={{
          width: '100%',
          maxWidth: '480px',
          padding: '32px',
          border: '1px solid #D9BB70',
          borderRadius: '20px',
          textAlign: 'center',
        }}
      >
        <p
          style={{
            color: '#B18C41',
            fontWeight: 700
          }}
        >
          SETAT BYOT — PAYMENT SANDBOX
        </p>

        <h1>الدفع الإلكتروني</h1>

        <p>تجربة بوابة الدفع الخاصة ببنك الاتحاد</p>

      

{/* هون بتنتهي خانة رقم الحجز */}


<label
  htmlFor="catering-booking-id"
  style={{ display: 'block', marginTop: '20px' }}
>
  رقم حجز الكيترينج
</label>

<input
  ref={bookingInputRef}
  id="catering-booking-id"
  type="text"
  value={cateringOrderId}
  onChange={(event) => setCateringOrderId(event.target.value)}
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
  style={{ display: 'block', marginTop: '16px' }}
>
  رمز رابط الدفع
</label>

<input
  ref={paymentTokenInputRef}
  id="payment-token"
  type="password"
  value={paymentToken}
  onChange={(event) => setPaymentToken(event.target.value)}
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
            disabled={isProcessing}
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
            cursor: 'pointer',
          }}
        >
          {isProcessing
  ? '⏳ جاري معالجة طلب الدفع...'
  : '💳 اختبار الاتصال ببنك الاتحاد'}
        </button>

        <div
          id="payment-form"
          style={{
            marginTop: '24px',
            textAlign: 'start',
          }}
        />

        <p
          style={{
            fontSize: '14px',
            marginTop: '20px',
          }}
        >
          هذه صفحة اختبار فقط، ولا تستقبل دفعات حقيقية.
        </p>
      </section>
    </main>
  );
}
